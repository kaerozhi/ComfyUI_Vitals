"""Browser regression for the action-bar readout.

Runs against an isolated ComfyUI server (defaults to 8189) and drives the system
Chrome/Edge, so no Playwright browser download is needed.

    VITALS_TEST_URL=http://127.0.0.1:8189 python tests/browser_actionbar.py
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
CARD = '[data-testid="action-bar-card"]'
TABS = '[data-testid="topbar-workflow-tabs"]'
STRIP = f"{CARD} .vitals-panel.vitals-actionbar"


def browser_path():
    for candidate in CANDIDATES:
        if candidate and os.path.isfile(candidate):
            return candidate
    raise SystemExit("No Chrome/Edge found; set CHROME_PATH.")


async def run():
    url = os.environ.get("VITALS_TEST_URL", "http://127.0.0.1:8189")
    shot = os.environ.get("VITALS_SHOT", "actionbar_shot.png")
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=browser_path(), headless=True,
            args=["--no-sandbox", "--disable-gpu", "--hide-scrollbars"])
        try:
            page = await browser.new_page(viewport={"width": 1600, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))

            # Start in action-bar mode: the readout must appear without opening the sidebar.
            await page.add_init_script(
                f"localStorage.setItem('{PREF_KEY}', JSON.stringify({{mode: 'actionbar'}}))")
            await page.goto(url)

            strip = page.locator(STRIP)
            await strip.wait_for(state="visible", timeout=90_000)
            await page.wait_for_timeout(2600)

            geometry = await strip.evaluate("""el => {
                const panel = el.getBoundingClientRect();
                const card = el.parentElement.getBoundingClientRect();
                const previous = el.previousElementSibling;
                const row = previous ? previous.getBoundingClientRect() : null;
                const parent = el.parentElement.parentElement;
                return {
                    panel: [Math.round(panel.x), Math.round(panel.y),
                            Math.round(panel.width), Math.round(panel.height)],
                    card: [Math.round(card.x), Math.round(card.y),
                           Math.round(card.width), Math.round(card.height)],
                    row: row ? [Math.round(row.width), Math.round(row.height)] : null,
                    maxHeight: parseFloat(getComputedStyle(parent).maxHeight),
                    // The whole point of this placement: it must not sit in the row that
                    // the workflow tabs share.
                    inTabRow: !!el.closest('[data-testid="topbar-workflow-tabs"]'),
                    overflowing: el.scrollWidth > el.clientWidth + 1,
                };
            }""")

            assert not geometry["inTabRow"], \
                f"action-bar strip ended up in the workflow tab row: {geometry}"
            assert geometry["row"], f"strip is not a sibling of the action row: {geometry}"
            # The card is a flex column sized by its first row, so the appended row must
            # span that row's width and must not widen the card.
            assert abs(geometry["panel"][2] - geometry["row"][0]) <= 2, \
                f"strip width does not match the action row: {geometry}"
            assert geometry["card"][2] - geometry["row"][0] <= 20, \
                f"strip widened the action bar card: {geometry}"
            assert geometry["card"][3] < geometry["maxHeight"], \
                f"action bar card exceeds its parent's max height: {geometry}"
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

            # The card is sized by its widest row, so a reading that changes width would
            # drag the card's left edge -- and the menu row above it -- sideways. Drive
            # the cells through their widest and narrowest readings and require the card
            # to hold still. The sweep runs inside one evaluate call so the poll timer
            # cannot overwrite the injected text halfway through.
            drift = await strip.evaluate("""el => {
                const card = el.parentElement;
                const cells = [...el.querySelectorAll('.vitals-value, .vitals-compact-detail')]
                    .filter(node => node.offsetParent !== null);
                const worst = ['100%', '1999.9 W', '191.9 / 192.0 GiB', '2000 / 2000 W'];
                const original = cells.map(node => node.textContent);
                const seen = [];
                for (const text of [...worst, '0%', '1 W']) {
                    cells.forEach(node => { node.textContent = text; });
                    const box = card.getBoundingClientRect();
                    seen.push([Math.round(box.x), Math.round(box.width)]);
                    void el.offsetWidth;
                }
                cells.forEach((node, index) => { node.textContent = original[index]; });
                const xs = seen.map(entry => entry[0]);
                const ws = seen.map(entry => entry[1]);
                return { x: Math.max(...xs) - Math.min(...xs),
                         width: Math.max(...ws) - Math.min(...ws),
                         samples: seen.length };
            }""")
            assert drift["x"] <= 1 and drift["width"] <= 1, \
                f"readings of different widths move the action bar card: {drift}"

            # The card is sized by its widest row. Once the readings are wider than the
            # buttons, the card grows leftwards and the buttons would sit at its left
            # edge with dead space to their right. Both rows must end at the same edge.
            edges = await strip.evaluate("""el => {
                const card = el.parentElement;
                const box = card.getBoundingClientRect();
                const row = card.children[0];
                const kids = [...row.children]
                    .filter(node => node.getBoundingClientRect().width > 0);
                const last = kids[kids.length - 1];
                return {
                    marked: card.classList.contains('vitals-actionbar-host'),
                    buttonGap: Math.round(box.right - last.getBoundingClientRect().right),
                    stripGap: Math.round(box.right - el.getBoundingClientRect().right),
                };
            }""")
            assert edges["marked"], "action bar host was not marked for the stylesheet"
            assert edges["buttonGap"] <= 8 and edges["stripGap"] <= 8, \
                f"readings and buttons do not share a right edge: {edges}"

            card = page.locator(CARD)
            box = await card.bounding_box()
            await page.screenshot(path=shot)
            await page.screenshot(path=shot.replace(".png", "_crop.png"),
                                  clip={"x": 0, "y": max(0, box["y"] - 50),
                                        "width": 1600, "height": 170})

            # The frontend rebuilds the action bar on layout changes, so the strip must
            # re-attach on its own.
            await strip.evaluate("el => el.remove()")
            await page.wait_for_timeout(1500)
            assert await strip.count() == 1, "strip did not re-attach after removal"

            # Round trip back to the sidebar through the strip's own Dock button.
            controls = page.locator(f"{STRIP} .vitals-actionbar-toggle")
            await page.locator(STRIP).hover()
            await controls.click()
            await page.wait_for_timeout(1500)
            assert await page.locator(f"{CARD} .vitals-panel").count() == 0, \
                "strip stayed in the action bar after Dock"
            docked = page.locator(".vitals-panel")
            assert await docked.count() == 1, "panel did not return to the sidebar"
            assert not await docked.evaluate("el => el.classList.contains('vitals-actionbar')"), \
                "panel kept the action bar class after Dock"

            assert not errors, errors
            print(f"PASS action bar: values {values}")
            print(f"     strip {geometry['panel']} in card {geometry['card']}, "
                  f"action row width {geometry['row'][0]}, "
                  f"card cap {geometry['maxHeight']}px")
            print("     not in the tab row, card not widened, live charts, "
                  "self re-attach, Dock returns to the sidebar")
            print(f"     card holds still across readings: x drift {drift['x']}px, "
                  f"width drift {drift['width']}px over {drift['samples']} samples")
            print(f"     right edges: buttons {edges['buttonGap']}px, "
                  f"readings {edges['stripGap']}px from the card edge")
            print(f"     screenshots: {shot}")
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
