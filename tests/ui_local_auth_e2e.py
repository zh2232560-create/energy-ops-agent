"""Browser verification for AUTH_MODE=local.

Usage (credentials come from the environment, never from source):
    ENERGY_E2E_USERNAME=... ENERGY_E2E_PASSWORD=... \
        python tests/ui_local_auth_e2e.py --base-url http://127.0.0.1:4326

The account must exist in the target instance (see scripts/set-local-credential.js).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "output" / "energy-ops-verification"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def launch_chromium(playwright):
    executable = os.environ.get("ENERGY_E2E_CHROMIUM", "").strip()
    if executable:
        return playwright.chromium.launch(executable_path=executable, headless=True)
    return playwright.chromium.launch(headless=True)


def login(page, username: str, password: str) -> None:
    page.wait_for_selector(".login-shell", timeout=15_000)
    page.get_by_label("用户名").fill(username)
    page.get_by_label("密码").fill(password)
    page.get_by_role("button", name="登录").click()
    page.wait_for_selector(".app-shell", timeout=20_000)
    page.wait_for_selector(".account-chip", timeout=15_000)
    page.wait_for_function(
        "() => !document.body.innerText.includes('正在加载会话与权限范围')",
        timeout=15_000,
    )
    page.wait_for_timeout(500)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:4326")
    args = parser.parse_args()
    username = os.environ.get("ENERGY_E2E_USERNAME", "").strip()
    password = os.environ.get("ENERGY_E2E_PASSWORD", "")
    if not username or not password:
        print("ENERGY_E2E_USERNAME and ENERGY_E2E_PASSWORD are required.", file=sys.stderr)
        return 2

    base = args.base_url.rstrip("/")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    report: dict = {
        "base_url": base,
        "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "checks": {},
        "console_errors": [],
        "page_errors": [],
    }
    console_errors: list[str] = []
    page_errors: list[str] = []

    with sync_playwright() as p:
        browser = launch_chromium(p)
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        page = context.new_page()
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )
        page.on("pageerror", lambda exc: page_errors.append(str(exc)))

        # 1. Unauthenticated visitors only see the login form.
        page.goto(base, wait_until="networkidle")
        page.wait_for_selector(".login-shell", timeout=15_000)
        report["checks"]["login_page_visible"] = "进入运维工作台" in page.locator("body").inner_text()
        report["checks"]["demo_identity_hidden"] = page.locator('select[aria-label="切换演示身份"]').count() == 0
        report["checks"]["session_gated"] = page.locator(".app-shell").count() == 0

        # 2. Valid local credentials open the workspace with the bound role.
        login(page, username, password)
        shell_text = page.locator("body").inner_text()
        report["checks"]["workspace_loaded"] = "电站总览" in shell_text or "总览" in shell_text
        report["checks"]["account_chip_visible"] = page.locator(".account-chip").count() == 1
        report["checks"]["logout_button_visible"] = page.get_by_label("退出登录").count() == 1
        report["checks"]["local_auth_hides_identity_switch"] = (
            page.locator('select[aria-label="切换演示身份"]').count() == 0
        )
        report["checks"]["data_flag_visible"] = page.locator(".demo-flag").count() == 1

        # 3. Cookie session works via API, and unsafe methods require the CSRF token.
        session_resp = context.request.get(f"{base}/api/session")
        session_json = session_resp.json()
        csrf_token = (session_json.get("auth") or {}).get("csrf_token")
        report["checks"]["session_cookie_authenticated"] = session_resp.status == 200 and bool(
            csrf_token
        )

        probe_body = {"message": "查看宣城丘陵光伏电站的实时功率和当前告警。"}
        without_csrf = context.request.post(f"{base}/api/agent", data=probe_body)
        without_csrf_json = without_csrf.json()
        report["checks"]["write_without_csrf_rejected"] = (
            without_csrf.status == 403
            and (without_csrf_json.get("error") or {}).get("code") == "CSRF_INVALID"
        )
        with_csrf = context.request.post(
            f"{base}/api/agent",
            data=probe_body,
            headers={"x-csrf-token": csrf_token or ""},
        )
        with_csrf_json = with_csrf.json()
        report["checks"]["write_with_csrf_accepted"] = (
            with_csrf.status == 200 and with_csrf_json.get("ok") is True
        )

        # 4. Logout clears the cookie and revokes the server-side session.
        page.get_by_label("退出登录").click()
        page.wait_for_selector(".login-shell", timeout=15_000)
        page.reload(wait_until="networkidle")
        page.wait_for_selector(".login-shell", timeout=15_000)
        after_logout = context.request.get(f"{base}/api/session")
        report["checks"]["logout_returns_to_login"] = page.locator(".login-shell").count() == 1
        report["checks"]["session_revoked_after_logout"] = after_logout.status == 401

        browser.close()

    # An unauthenticated /api/session returns 401 by design; Chromium logs that
    # network response as a console error before the login form is shown.
    expected_console_errors = [msg for msg in console_errors if "401 (Unauthorized)" in msg]
    unexpected_console_errors = [msg for msg in console_errors if msg not in expected_console_errors]
    report["console_errors"] = unexpected_console_errors
    report["expected_auth_challenges"] = expected_console_errors
    report["page_errors"] = page_errors
    report["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    failures = [name for name, value in report["checks"].items() if value is not True]
    if unexpected_console_errors or page_errors:
        failures.append("browser_errors")
    report["failures"] = failures
    report_path = OUT_DIR / "local-auth-report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"report": str(report_path), "failures": failures, "checks": report["checks"]}, ensure_ascii=False, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
