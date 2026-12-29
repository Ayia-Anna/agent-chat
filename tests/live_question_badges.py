"""Optional Chrome step for live-concurrent-questions.mjs with AC_TEST_WEB."""
import sys
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

url, newer, older = sys.argv[1:]
assert urlsplit(url).hostname == "127.0.0.1" and urlsplit(url).port != 43120
assert {newer, older} == {"First", "Second"}
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.set_default_timeout(10000)
    page.goto(url)
    badge = page.locator(".room-item .pending-count")
    expect(badge).to_have_text(["待回答 1", "待回答 1"])
    folder = page.locator(".project-row button[aria-expanded]").filter(has_text="Temporary test")
    folder.click()
    expect(folder.locator(".pending-count")).to_have_text("待回答 2")
    folder.click()
    for name, color, count in [(newer, "BLUE", 1), (older, "RED", 0)]:
        page.locator(".room-item").filter(has_text=name).click()
        expect(page.locator(".room-context h1")).to_have_text(name)
        card = page.locator(".interaction-card")
        card.get_by_role("radio", name=color).check()
        card.get_by_role("button", name="提交回答").click()
        expect(badge).to_have_count(count)
        print("Chrome", name, color, count, flush=True)
        if count:
            assert input() == "continue"
    browser.close()
