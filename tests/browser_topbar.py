"""Browser regression for the top-bar readout.

Runs against an isolated ComfyUI server (defaults to 8189) and drives the system
Chrome/Edge, so no Playwright browser download is needed.

    VITALS_TEST_URL=http://127.0.0.1:8189 python tests/browser_topbar.py
"""
import asyncio
import os

from playwright.async_api import async_playwright

CANDIDATES = (
    os.environ.get("CHROME_PATH"),
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
)

PREF_KEY = "ComfyUI.Vitals.preferences"
BAR = '[data-testid="topbar-workflow-tabs"]'
STRIP = f"{BAR} .vitals-panel.vitals-topbar"


def browser_path():
    for candidate in CANDIDATES:
        if candidate and os.path.isfile(candidate):
            return candidate
    raise SystemExit("No Chrome/Edge found; set CHROME_PATH.")


async def run():
    url = os.environ.get("VITALS_TEST_URL", "http://127.0.0.1:8189")
    shot = os.environ.get("VITALS_SHOT", "topbar_shot.png")
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=browser_path(), headless=True,
            args=["--no-sandbox", "--disable-gpu", "--hide-scrollbars"])
        try:
            page = await browser.new_page(viewport={"width": 1600, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))

            # Start in top-bar mode: the strip must appear without opening the sidebar.
            await page.add_init_script(
                f"localStorage.setItem('{PREF_KEY}', JSON.stringify({{mode: 'topbar'}}))")
            await page.goto(url)

            strip = page.locator(STRIP)
            await strip.wait_for(state="visible", timeout=90_000)

            await page.wait_for_function(
                f"document.querySelector('{STRIP}:not(.vitals-stale)') !== null", timeout=30_000)
            await page.wait_for_timeout(2600)

            geometry = await strip.evaluate("""el => {
                const panel = el.getBoundingClientRect();
                const bar = el.parentElement.getBoundingClientRect();
                const actions = el.parentElement
                    .querySelector('[data-testid="integrated-tab-bar-actions"]');
                const actionsRect = actions ? actions.getBoundingClientRect() : null;
                return {
                    panel: [Math.round(panel.x), Math.round(panel.y),
                            Math.round(panel.width), Math.round(panel.height)],
                    bar: [Math.round(bar.x), Math.round(bar.y),
                          Math.round(bar.width), Math.round(bar.height)],
                    actionsLeft: actionsRect ? Math.round(actionsRect.left) : null,
                    inside: panel.top >= bar.top - 1 && panel.bottom <= bar.bottom + 1,
                    clearsActions: actionsRect ? panel.right <= actionsRect.left + 1 : null,
                    overflowing: el.scrollWidth > el.clientWidth + 1,
                };
            }""")
            assert geometry["inside"], f"strip is not inside the top bar row: {geometry}"
            assert geometry["clearsActions"] is not False, f"strip overlaps the right actions: {geometry}"
            assert not geometry["overflowing"], f"strip content overflows: {geometry}"

            values = await strip.locator(".vitals-value").all_inner_texts()
            charts = strip.locator(".vitals-chart path:not(.vitals-chart-area)")
            # The first CPU sample is a psutil baseline and reports no value, so wait
            # until every chart has a real segment before comparing growth.
            await page.wait_for_function("""() => {
                const paths = document.querySelectorAll(
                    '""" + STRIP + """ .vitals-chart path:not(.vitals-chart-area)');
                return paths.length > 0
                    && [...paths].every(p => (p.getAttribute('d') || '').includes('L'));
            }""", timeout=30_000)
            before = await charts.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))")
            await page.wait_for_timeout(2600)
            after = await charts.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))")
            assert all(len(new) > len(old) for old, new in zip(before, after)), (before, after)

            await page.screenshot(path=shot)
            await page.screenshot(path=shot.replace(".png", "_crop.png"),
                                  clip={"x": 0, "y": 0, "width": 1600, "height": 120})

            # The frontend may rebuild the bar, so the strip must re-attach on its own.
            await strip.evaluate("el => el.remove()")
            await page.wait_for_timeout(1200)
            assert await strip.count() == 1, "strip did not re-attach after removal"

            # Round trip back to the sidebar through the strip's own Dock button.
            controls = page.locator(f"{STRIP} .vitals-topbar-toggle")
            await page.locator(STRIP).hover()
            await controls.click()
            await page.wait_for_timeout(1500)
            assert await page.locator(f"{BAR} .vitals-panel").count() == 0, \
                "strip stayed in the top bar after Dock"
            docked = page.locator(".vitals-panel")
            assert await docked.count() == 1, "panel did not return to the sidebar"
            assert not await docked.evaluate("el => el.classList.contains('vitals-topbar')"), \
                "panel kept the top bar class after Dock"

            assert not errors, errors
            print(f"PASS top bar: values {values}")
            print(f"     strip {geometry['panel']} inside bar {geometry['bar']}, "
                  f"right actions start at {geometry['actionsLeft']}")
            print("     live charts, self re-attach, Dock returns to the sidebar")
            print(f"     screenshots: {shot}")
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
