"""Browser regression for the power card and the manual cache clear.

Runs against an isolated ComfyUI server (defaults to 8189) and drives the system
Chrome/Edge, so no Playwright browser download is needed.

    VITALS_TEST_URL=http://127.0.0.1:8189 python tests/browser_power.py
"""
import asyncio
import json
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
    shot = os.environ.get("VITALS_SHOT", "power_shot.png")
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=browser_path(), headless=True,
            args=["--no-sandbox", "--disable-gpu", "--hide-scrollbars"])
        try:
            page = await browser.new_page(viewport={"width": 1600, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))

            purges = []

            async def record_purge(route):
                purges.append(route.request.post_data)
                await route.continue_()

            await page.route("**/vitals/purge", record_purge)

            await page.add_init_script(
                f"localStorage.setItem('{PREF_KEY}', JSON.stringify({{mode: 'topbar'}}))")
            await page.goto(url)

            strip = page.locator(STRIP)
            await strip.wait_for(state="visible", timeout=90_000)
            await page.wait_for_function(
                f"document.querySelector('{STRIP}:not(.vitals-stale)') !== null", timeout=30_000)
            await page.wait_for_timeout(2600)

            # The stats payload must carry wattage for the card to render a reading.
            stats = await page.evaluate(
                "async () => (await (await fetch('/vitals/stats')).json())")
            device = (stats.get("gpus") or [{}])[0]
            assert "power" in device, f"stats payload has no power field: {stats}"
            assert "power_limit" in device, f"stats payload has no power_limit field: {stats}"

            power = strip.locator(".vitals-metric-power")
            assert await power.count() == 1, "the strip has no power card"

            label = (await power.locator("h3").inner_text()).strip()
            assert label == "PWR", f"unexpected power card label: {label!r}"

            reading = (await power.locator(".vitals-value").inner_text()).strip()
            expected = device["power"]
            if expected is None:
                assert reading == "N/A", f"power card shows {reading!r} without a reading"
            else:
                assert reading.endswith(" W"), f"power card does not read in watts: {reading!r}"
                shown = float(reading.split()[0])
                assert abs(shown - round(expected, 1)) < 1.0, (shown, expected)

            detail = (await power.locator(".vitals-detail").inner_text()).strip()
            limit = device["power_limit"]
            if limit:
                assert f"Limit {round(limit)} W" in detail, (detail, limit)

            # Power must also appear in the compact top-bar rendering.
            compact = (await power.locator(".vitals-compact-detail").inner_text()).strip()
            if limit and expected is not None:
                assert compact.endswith("W"), f"compact reading is not in watts: {compact!r}"

            await page.screenshot(path=shot)
            await page.screenshot(path=shot.replace(".png", "_crop.png"),
                                  clip={"x": 0, "y": 0, "width": 1600, "height": 120})

            # The Clear cache control must reach the backend endpoint exactly once.
            await strip.hover()
            button = strip.locator(".vitals-clear")
            assert (await button.inner_text()).strip() == "Clear cache"
            await button.click()
            await page.wait_for_function(
                "() => performance.getEntriesByType('resource')"
                ".some(e => e.name.includes('/vitals/purge'))", timeout=15_000)
            await page.wait_for_timeout(600)
            assert len(purges) == 1, f"expected one purge request, saw {purges}"
            assert (await button.inner_text()).strip() == "Clear cache", \
                "the button did not reset its label"

            # A second click must still work: the in-flight guard has to release.
            await strip.hover()
            await button.click()
            await page.wait_for_timeout(1200)
            assert len(purges) == 2, f"second clear did not fire: {purges}"
            strip_purges = len(purges)

            # The canvas context menu exposes the same action without the sidebar.
            menu = await page.evaluate("""async () => {
                const { app } = await import('/scripts/app.js');
                return app.canvas.getCanvasMenuOptions()
                    .map(item => item === null ? null : (item.content ?? item.label ?? null));
            }""")
            assert "Clear memory cache" in menu, f"canvas menu is missing the entry: {menu}"

            calls = await page.evaluate("""async () => {
                const { app } = await import('/scripts/app.js');
                const ext = app.extensions.find(e => e.name === 'ComfyUI.Vitals');
                const before = performance.getEntriesByType('resource')
                    .filter(e => e.name.includes('/vitals/purge')).length;
                const item = ext.getCanvasMenuItems(app.canvas).find(i => i && i.callback);
                item.callback();
                return { before };
            }""")
            await page.wait_for_timeout(1500)
            total = await page.evaluate(
                "() => performance.getEntriesByType('resource')"
                ".filter(e => e.name.includes('/vitals/purge')).length")
            assert total > calls["before"], "the canvas menu entry did not trigger a purge"
            after = total

            assert not errors, errors
            print(f"PASS power card: {label} {reading} ({detail})")
            print(f"     compact {compact!r}, payload power={expected} limit={limit}")
            print(f"     clear cache fired {len(purges)} times from the strip, "
                  f"{after - calls['before']} more from the canvas menu")
            print(f"     screenshots: {shot}")
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
