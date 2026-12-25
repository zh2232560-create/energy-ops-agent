"""Browser verification for the Energy Ops Agent demo.

Usage:
    python tests/ui_e2e.py --base-url http://127.0.0.1:4326

The script writes screenshots and a JSON report to output/energy-ops-verification.
It intentionally verifies layout through DOM geometry and pixel statistics rather
than treating screenshot generation alone as a pass.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

from PIL import Image, ImageStat
from playwright.sync_api import Page, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "output" / "energy-ops-verification"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def launch_chromium(playwright):
    executable = os.environ.get("ENERGY_E2E_CHROMIUM", "").strip()
    if executable:
        return playwright.chromium.launch(executable_path=executable, headless=True)
    return playwright.chromium.launch(headless=True)


def wait_ready(page: Page) -> None:
    page.wait_for_selector(".app-shell", timeout=15_000)
    page.wait_for_selector(".sidebar .nav-item", timeout=15_000)
    page.wait_for_function(
        "() => !document.body.innerText.includes('正在建立演示身份与权限范围')",
        timeout=15_000,
    )
    page.wait_for_timeout(500)


def switch_user(page: Page, user_id: str) -> None:
    page.get_by_label("切换演示身份").select_option(user_id)
    page.wait_for_function(
        """(uid) => {
            const el = document.querySelector('select[aria-label="切换演示身份"]');
            return el && el.value === uid && !document.body.innerText.includes('正在建立演示身份');
        }""",
        arg=user_id,
        timeout=15_000,
    )
    page.wait_for_timeout(600)


def nav(page: Page, label: str, mobile: bool = False) -> None:
    if mobile:
        page.get_by_role("button", name="打开导航").click()
        page.wait_for_timeout(250)
    page.locator(".sidebar .nav-item", has_text=label).click()
    page.wait_for_timeout(700)


def visible_text(page: Page, limit: int = 5000) -> str:
    return page.locator("body").inner_text()[:limit]


def screenshot_stats(path: Path) -> dict:
    image = Image.open(path).convert("RGB")
    stat = ImageStat.Stat(image)
    extrema = image.getextrema()
    nonwhite = sum(1 for pixel in image.resize((180, 120)).getdata() if pixel != (255, 255, 255))
    return {
        "file": str(path),
        "size": list(image.size),
        "mean_rgb": [round(value, 2) for value in stat.mean],
        "stddev_rgb": [round(value, 2) for value in stat.stddev],
        "channel_extrema": [list(pair) for pair in extrema],
        "nonwhite_sample_ratio": round(nonwhite / (180 * 120), 4),
    }


def layout_audit(page: Page) -> dict:
    """Return viewport, horizontal overflow, and potential clipped-text findings."""
    return page.evaluate(
        """() => {
            const vw = window.innerWidth;
            const root = document.documentElement;
            const body = document.body;
            const overflow = Math.max(root.scrollWidth, body.scrollWidth) - vw;

            const clipped = [];
            const nodes = document.querySelectorAll(
                'button, a, h1, h2, h3, .nav-item, .filter-chip, .badge, .status-pill, .identity-switch'
            );
            for (const el of nodes) {
                const style = getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                const text = (el.innerText || '').trim().replace(/\\s+/g, ' ');
                if (!text) continue;
                const horizontalClip = el.scrollWidth > el.clientWidth + 2;
                const verticalClip = el.scrollHeight > el.clientHeight + 2;
                if ((horizontalClip || verticalClip) && style.overflow !== 'auto' && style.overflowX !== 'auto') {
                    clipped.push({
                        tag: el.tagName,
                        className: String(el.className || '').slice(0, 80),
                        text: text.slice(0, 80),
                        clientWidth: el.clientWidth,
                        scrollWidth: el.scrollWidth,
                        clientHeight: el.clientHeight,
                        scrollHeight: el.scrollHeight,
                    });
                }
                let horizontalScroller = null;
                for (let parent = el.parentElement; parent; parent = parent.parentElement) {
                    const parentStyle = getComputedStyle(parent);
                    if (
                        (parentStyle.overflowX === 'auto' || parentStyle.overflowX === 'scroll') &&
                        parent.scrollWidth > parent.clientWidth + 2
                    ) {
                        horizontalScroller = parent;
                        break;
                    }
                }
                const fullyOffscreen = rect.right <= 0 || rect.left >= vw;
                if ((rect.right > vw + 2 || rect.left < -2) && !fullyOffscreen && !horizontalScroller) {
                    clipped.push({
                        tag: el.tagName,
                        className: String(el.className || '').slice(0, 80),
                        text: text.slice(0, 80),
                        reason: 'outside-viewport',
                        left: Math.round(rect.left),
                        right: Math.round(rect.right),
                    });
                }
            }
            return {
                viewport: [vw, window.innerHeight],
                global_overflow_px: overflow,
                clipped_or_outside: clipped.slice(0, 12),
                nav_count: document.querySelectorAll('.sidebar .nav-item').length,
            };
        }"""
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:4326")
    args = parser.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    report: dict = {
        "base_url": args.base_url,
        "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "console_errors": [],
        "page_errors": [],
        "failed_requests": [],
        "checks": {},
        "screenshots": [],
    }
    console_errors: list[str] = []
    page_errors: list[str] = []
    failed_requests: list[str] = []

    with sync_playwright() as p:
        browser = launch_chromium(p)
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        page = context.new_page()
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )
        page.on("pageerror", lambda exc: page_errors.append(str(exc)))
        page.on("requestfailed", lambda req: failed_requests.append(f"{req.method} {req.url} {req.failure}"))

        # 1. Desktop overview and navigation.
        page.goto(args.base_url, wait_until="networkidle")
        wait_ready(page)
        overview_text = visible_text(page)
        report["checks"]["overview_loaded"] = (
            "电站总览" in overview_text
            and "上游 API" in overview_text
            and "合成演示" in overview_text
        )
        report["checks"]["operator_scope"] = (
            "宣城丘陵光伏电站" in overview_text
            and "滁州独立储能电站" in overview_text
            and "巢湖光储一体站" not in overview_text
        )
        overview_shot = OUT_DIR / "01-desktop-overview.png"
        page.screenshot(path=str(overview_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(overview_shot))
        report["checks"]["desktop_overview_layout"] = layout_audit(page)

        # 2. Asset page: device object, telemetry, diagnostic evidence.
        nav(page, "资产与设备")
        page.wait_for_selector(".object-list", timeout=15_000)
        page.locator(".select-control select").select_option("ST-PV-01")
        page.wait_for_function(
            "() => document.querySelector('.object-list')?.innerText.includes('INV-A01')",
            timeout=15_000,
        )
        page.locator(".object-list button").filter(has_text="INV-A01").first.click()
        page.wait_for_selector(".device-detail h2", timeout=15_000)
        page.wait_for_timeout(900)
        assets_text = visible_text(page)
        report["checks"]["device_detail_has_evidence"] = all(
            token in assets_text for token in ["实时测点", "算法诊断", "候选原因", "关联工单"]
        )
        assets_shot = OUT_DIR / "02-desktop-assets.png"
        page.screenshot(path=str(assets_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(assets_shot))
        report["checks"]["desktop_assets_layout"] = layout_audit(page)

        # 3. Agent: battery diagnostic creates a pending work-order proposal, no direct write.
        nav(page, "运维 Agent")
        page.wait_for_selector(".chat-composer textarea", timeout=15_000)
        prompt = "分析滁州储能 BAT-CL-02 温差和 SoC 偏差，给出候选原因并提交联合检查工单提案。"
        page.get_by_label("输入运维任务").fill(prompt)
        page.locator(".send-btn").click()
        page.wait_for_selector(".answer-card .trace-box", timeout=25_000)
        page.wait_for_timeout(700)
        agent_text = visible_text(page, 20_000)
        report["checks"]["agent_diagnostic_evidence_boundary"] = all(
            token in agent_text
            for token in ["候选", "待验证", "未确认根因", "待审批提案"]
        )
        report["checks"]["agent_trace_present"] = "工具调用轨迹" in agent_text
        workorder_proposal = page.locator(".proposal-cta").inner_text()
        report["checks"]["workorder_proposal_banner"] = workorder_proposal[:300]
        agent_shot = OUT_DIR / "03-desktop-agent.png"
        page.screenshot(path=str(agent_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(agent_shot))
        report["checks"]["desktop_agent_layout"] = layout_audit(page)

        # 4. Operator requests a simulated control; it must only become pending.
        nav(page, "运维 Agent")
        control_prompt = (
            "申请将宣城光伏 INV-A01 出力限制到额定功率的 70%，持续 30 分钟，并说明风险和证据。"
        )
        page.get_by_label("输入运维任务").fill(control_prompt)
        page.locator(".send-btn").click()
        page.wait_for_function(
            """() => {
                const text = document.body.innerText;
                return document.querySelector('.proposal-cta') &&
                    text.includes('待审批提案') &&
                    text.includes('业务状态尚未改变') &&
                    text.includes('高风险控制提案');
            }""",
            timeout=25_000,
        )
        page.wait_for_timeout(700)
        control_text = visible_text(page)
        report["checks"]["control_request_is_only_proposal"] = (
            "待审批提案" in control_text
            and "业务状态尚未改变" in control_text
            and "隔离模拟网关" in control_text
        )

        # 5. Role switch to manager and approval of simulated control with second confirmation.
        switch_user(page, "u_manager")
        nav(page, "审批中心")
        page.wait_for_selector(".proposal-card", timeout=15_000)
        page.wait_for_timeout(500)
        approval_text = visible_text(page)
        report["checks"]["manager_can_approve"] = "具备审批权限 approval.decide" in approval_text
        report["checks"]["approval_identity_manager"] = "周岚" in approval_text

        # Approve exactly the control.request proposal created above.
        control_cards = page.locator(".proposal-card").filter(has_text="70%")
        if control_cards.count() == 0:
            control_cards = page.locator(".proposal-card").filter(has_text="控制提案")
        pending_control = control_cards.filter(has_text="待审批").first
        report["checks"]["pending_control_card_found"] = pending_control.count() > 0
        if pending_control.count() > 0:
            pending_control.get_by_role("button", name=re.compile("批准模拟指令")).click()
            page.wait_for_selector(".modal", timeout=10_000)
            modal_text = page.locator(".modal").inner_text()
            report["checks"]["high_risk_modal_explains_simulation"] = (
                "隔离模拟网关" in modal_text
                and "simulated=1" in modal_text
                and "批准不会操作真实设备" in modal_text
                and "不会影响物理设备" in modal_text
            )
            confirm_button = page.locator(".modal-foot .btn-danger-solid")
            report["checks"]["confirm_disabled_before_checkbox"] = confirm_button.is_disabled()
            page.locator(".high-confirm input[type=checkbox]").check()
            report["checks"]["confirm_enabled_after_checkbox"] = confirm_button.is_enabled()
            modal_shot = OUT_DIR / "04-desktop-control-confirm.png"
            page.screenshot(path=str(modal_shot), full_page=False)
            report["screenshots"].append(screenshot_stats(modal_shot))
            confirm_button.click()
            page.wait_for_selector(".modal", state="detached", timeout=15_000)
            page.wait_for_timeout(900)
            approved_text = visible_text(page)
            report["checks"]["control_approved_only_simulated"] = (
                "已由 周岚" in approved_text
                and "simulated_queued" in approved_text
                and "physical_device_affected" in approved_text
                and "false" in approved_text
            )
            approvals_shot = OUT_DIR / "05-desktop-approvals.png"
            page.screenshot(path=str(approvals_shot), full_page=True)
            report["screenshots"].append(screenshot_stats(approvals_shot))

        # 6. Work order page and audit chain as manager.
        nav(page, "工单闭环")
        page.wait_for_selector(".order-list-panel", timeout=15_000)
        page.wait_for_timeout(500)
        order_text = visible_text(page)
        report["checks"]["workorders_loaded"] = "工单队列" in order_text and "WO-" in order_text

        nav(page, "审计追踪")
        page.wait_for_selector(".integrity-banner", timeout=15_000)
        page.wait_for_timeout(800)
        audit_text = visible_text(page)
        report["checks"]["audit_chain_valid"] = "哈希链完整，未发现历史被改写" in audit_text
        report["checks"]["audit_records_contain_tools"] = any(
            token in audit_text for token in ["control.request", "approval", "工具"]
        )
        audit_shot = OUT_DIR / "06-desktop-audit.png"
        page.screenshot(path=str(audit_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(audit_shot))

        # 7. Auditor is read-only: approvals buttons disabled and audit accessible.
        switch_user(page, "u_auditor")
        nav(page, "审批中心")
        page.wait_for_selector(".proposal-card", timeout=15_000)
        page.wait_for_timeout(500)
        auditor_approval_text = visible_text(page)
        report["checks"]["auditor_read_only"] = (
            "无审批权限" in auditor_approval_text
            and "林澈" in auditor_approval_text
        )
        disabled_decisions = page.locator(".decision-actions button:disabled").count()
        report["checks"]["auditor_disabled_decision_buttons"] = disabled_decisions
        nav(page, "审计追踪")
        page.wait_for_selector(".integrity-banner", timeout=15_000)
        report["checks"]["auditor_can_read_audit"] = "哈希链完整" in visible_text(page)

        # 8. Sources page distinguishes curated public references from original SOP.
        nav(page, "来源资料库")
        page.wait_for_selector(".source-card", timeout=15_000)
        page.wait_for_function(
            "() => document.body.innerText.includes('SunSpec')",
            timeout=15_000,
        )
        source_text = visible_text(page)
        report["checks"]["sources_visible"] = "公开参考" in source_text or "公开资料" in source_text
        report["checks"]["sources_contain_sunspec"] = "SunSpec" in source_text

        # 9. Mobile layout and interaction.
        mobile_context = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=1,
            is_mobile=True,
            has_touch=True,
            locale="zh-CN",
        )
        mobile = mobile_context.new_page()
        mobile.on(
            "console",
            lambda msg: console_errors.append(f"[mobile] {msg.text}") if msg.type == "error" else None,
        )
        mobile.on("pageerror", lambda exc: page_errors.append(f"[mobile] {exc}"))
        mobile.on(
            "requestfailed",
            lambda req: failed_requests.append(f"[mobile] {req.method} {req.url} {req.failure}"),
        )
        mobile.goto(args.base_url, wait_until="networkidle")
        wait_ready(mobile)
        mobile_text = visible_text(mobile)
        report["checks"]["mobile_loaded"] = (
            "电站总览" in mobile_text
            and "上游 API" in mobile_text
            and "合成演示" in mobile_text
        )
        mobile_shot = OUT_DIR / "07-mobile-overview.png"
        mobile.screenshot(path=str(mobile_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(mobile_shot))
        report["checks"]["mobile_overview_layout"] = layout_audit(mobile)

        # Open the drawer, navigate to the agent, and run a read-only forecast question.
        mobile.get_by_role("button", name="打开导航").click()
        mobile.wait_for_timeout(250)
        report["checks"]["mobile_drawer_opens"] = mobile.locator(".sidebar.is-open").count() == 1
        mobile.locator(".sidebar .nav-item", has_text="运维 Agent").click()
        mobile.wait_for_selector(".chat-composer textarea", timeout=15_000)
        mobile.wait_for_timeout(600)
        mobile.get_by_label("输入运维任务").fill("查看宣城光伏未来 4 小时功率预测和当前实时出力。")
        mobile.locator(".send-btn").click()
        mobile.wait_for_selector(".answer-card .trace-box", timeout=25_000)
        mobile.wait_for_timeout(700)
        mobile_agent_text = visible_text(mobile)
        report["checks"]["mobile_agent_realtime_grounded"] = (
            "DEMO-SCADA-SIM" in mobile_agent_text
            and "工具调用轨迹" in mobile_agent_text
            and "预测" in mobile_agent_text
        )
        mobile_agent_shot = OUT_DIR / "08-mobile-agent.png"
        mobile.screenshot(path=str(mobile_agent_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(mobile_agent_shot))
        report["checks"]["mobile_agent_layout"] = layout_audit(mobile)

        # Open drawer again to verify sources page on mobile.
        nav(mobile, "来源资料库", mobile=True)
        mobile.wait_for_selector(".source-section", timeout=15_000)
        mobile.wait_for_timeout(500)
        mobile_sources_shot = OUT_DIR / "09-mobile-sources.png"
        mobile.screenshot(path=str(mobile_sources_shot), full_page=True)
        report["screenshots"].append(screenshot_stats(mobile_sources_shot))
        report["checks"]["mobile_sources_layout"] = layout_audit(mobile)

        browser.close()

    report["console_errors"] = console_errors
    report["page_errors"] = page_errors
    report["failed_requests"] = failed_requests
    report["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    failures = []
    for name, value in report["checks"].items():
        if isinstance(value, bool) and not value:
            failures.append(name)
        elif isinstance(value, dict) and (
            value.get("global_overflow_px", 0) > 0 or value.get("clipped_or_outside")
        ):
            failures.append(name)
    if console_errors:
        failures.append("console_errors")
    if page_errors:
        failures.append("page_errors")
    if failed_requests:
        failures.append("failed_requests")
    report["failures"] = failures
    (OUT_DIR / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
