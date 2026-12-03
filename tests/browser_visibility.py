"""Optional browser regression: run against an isolated ComfyUI server on 8189."""
import asyncio
import os

from playwright.async_api import async_playwright


async def run():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=os.environ.get("CHROME_PATH", "/usr/bin/google-chrome"),
            headless=True, args=["--no-sandbox"])
        try:
            page = await browser.new_page(viewport={"width": 1440, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            requests = []
            sample = dict(timestamp=1, cpu_percent=35,
                          ram=dict(used=8, total=10, percent=80),
                          gpus=[dict(id="0", name="Test GPU", utilization=75,
                                     memory_used=12, memory_total=24, temperature=65,
                                     power=210.5, power_limit=450)])

            async def respond(route):
                requests.append(route.request.url)
                await route.fulfill(json=sample)

            await page.route("**/vitals/stats", respond)
            await page.goto(os.environ.get("VITALS_TEST_URL", "http://127.0.0.1:8189"))
            button = page.get_by_role("button", name="ComfyUI Vitals: system resources", exact=True)
            await button.click()
            panel = page.locator(".vitals-panel")
            await panel.get_by_label("Refresh", exact=True).select_option("1000")
            await page.wait_for_function("document.querySelector('.vitals-panel:not(.vitals-stale)') !== null")
            await page.wait_for_timeout(2200)
            for detached in (False, True):
                if detached:
                    await panel.get_by_role("button", name="Detach", exact=True).click()
                paths = panel.locator(".vitals-chart path:not(.vitals-chart-area)")
                before = await paths.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))")
                assert all("L" in path for path in before), before
                # Inject browser visibility state, retaining the actual frontend and event handlers.
                await page.evaluate("""() => {
                    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
                    document.dispatchEvent(new Event('visibilitychange'));
                }""")
                count = len(requests)
                await page.wait_for_timeout(1300)
                assert len(requests) == count, "Polling continued while hidden"
                assert await paths.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))") == before
                assert "vitals-stale" in await panel.get_attribute("class")
                assert await panel.locator(".vitals-status").count() == 0
                await page.evaluate("""() => {
                    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
                    document.dispatchEvent(new Event('visibilitychange'));
                }""")
                await page.wait_for_function("document.querySelector('.vitals-panel:not(.vitals-stale)') !== null")
                after = await paths.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))")
                assert all(path.count("M") >= 2 for path in after), after
                assert all(len(new) > len(old) for old, new in zip(before, after))
            await panel.get_by_role("button", name="Pause", exact=True).click()
            assert all(not path for path in await paths.evaluate_all("nodes => nodes.map(n => n.getAttribute('d'))"))
            assert not errors, errors
            print("PASS docked/detached visibility: history retained, polling suspended, resume gaps, explicit pause reset; no page errors")
        finally:
            await browser.close()


asyncio.run(run())
