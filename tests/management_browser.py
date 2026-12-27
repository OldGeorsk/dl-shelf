"""Exercise management in a disposable library without contacting DLsite."""
import sys
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
from dlsite_tool.models import Work


def run(page, url):
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_default_timeout(3500)
    page.goto(url)
    click = page.click
    rows = page.locator("[data-work-row]")
    rows.first.wait_for()
    assert rows.count() == 12
    start = page.locator("#manageWorks").bounding_box()
    click("#manageWorks")
    assert page.locator("#manageWorks").bounding_box()["x"] == start["x"]
    click("#pageCheck")
    assert page.locator(".work-check:checked").count() == 12
    click("#clearSelection")
    rows.nth(0).click()
    rows.nth(2).click(modifiers=["Shift"])
    assert page.locator(".work-check:checked").count() == 3
    assert not page.locator("#workDetails").is_visible()
    assert page.locator("#selectionPanel").evaluate("e=>getComputedStyle(e).animationDuration") == "0.18s"
    click("#selectionPanel .primary")
    page.wait_for_selector("#selectionPanel .policy-actions p")
    assert page.locator(".excluded-label").count() == 3
    click("#selectionPanel .policy-actions p button")
    page.wait_for_selector(".excluded-label", state="detached")
    click("#selectionPanel .primary")
    page.wait_for_selector(".excluded-label")
    click("#nextPage")
    click("#selectPage")
    assert page.locator("#selectedWorks strong").count() == 6
    click("#clearSelection")
    click('[data-view="gallery"]')
    page.locator(".work-check").first.press("Space")
    assert page.locator(".work-check:checked").count() == 1
    page.keyboard.press("Escape")
    page.wait_for_selector("#worksBody tr")
    assert rows.count() == 12
    click("#nextPage")
    click("#manageWorks")
    page.fill("#searchInput", "RJ000001")
    page.wait_for_function("document.querySelectorAll('[data-work-row]').length===1")
    page.keyboard.press("Escape")
    page.wait_for_function("document.querySelectorAll('[data-work-row]').length===3")
    assert page.input_value("#searchInput") == ""
    click("#prevPage")
    page.reload()
    page.wait_for_selector(".excluded-label")
    click("#updateMenu")
    click("#openExclusions")
    page.wait_for_selector("#policyList input")
    assert page.locator("#policyList input").count() == 3
    page.select_option("#policyReason", "missing")
    assert page.locator("#policyList input").count() == 3
    click("#policyAll")
    click("#exclusionManager footer button")
    page.wait_for_selector("#exclusionManager footer p")
    assert not page.locator(".excluded-label").count()
    page.keyboard.press("Escape")
    rows.first.click()
    click("#detailPolicy button")
    page.wait_for_selector("#detailPolicy p")
    click("#pinDetails")
    click("#manageWorks")
    rows.first.click()
    click("#manageWorks")
    page.wait_for_selector("body.split #workDetails[open]")
    page.keyboard.press("Escape")
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": 1024, "height": 640})
    click('[data-locale="en"]')
    click("#manageWorks")
    click("#selectPage")
    assert page.locator("#selectionPanel").evaluate("e=>getComputedStyle(e).animationName") == "none"
    click("#selectionPanel .primary")
    page.wait_for_selector("#selectionPanel .policy-actions p")
    assert page.locator(".excluded-label").count() == 12
    assert not errors, errors


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as p:
        server.DB_PATH = Path(tmp) / "library.sqlite3"
        with server.Store(server.DB_PATH) as store:
            for i in range(15):
                rj = f"RJ{i:06d}"
                store.upsert_scanned([Work(rj, local_title=f"Sample work {i}")])
                store.update_metadata(Work(rj, fetch_status="失败", failure_reason="HTTP 404"))
        http = server.WebUIServer(0)
        threading.Thread(target=http.serve_forever, daemon=True).start()
        browser = p.chromium.launch(channel="msedge")
        try:
            run(browser.new_page(locale="zh-CN", viewport={"width": 1366, "height": 800}),
                f"http://127.0.0.1:{http.server_port}")
        finally:
            browser.close()
            http.shutdown()
            http.server_close()
