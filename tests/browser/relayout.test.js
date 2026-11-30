// Laying the graph out again (e.g. after choosing a subset): hosts glide from
// where they were to their new places.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture} = require('./harness');

test('hosts glide to their new places when the graph is laid out again', async () => {
    const {page, close} = await open({data: fixture('random40')});
    try {
        // Position in the drawing's own coordinates (the host's translate plus
        // the drawing's vertical offset), independent of the zoom
        const position = () => page.evaluate(() => {
            const a = document.querySelector('.topologygraph-viewport a[href="#queue"]');
            const content = document.querySelector('.topologygraph-viewport svg > g > g');
            const xy = t => (/translate\(([-\d.e]+)[ ,]+([-\d.e]+)\)/.exec(t) || [0, 0, 0]).slice(1).map(Number);
            const [x, y] = xy(a.getAttribute('transform'));
            const [, offset] = xy(content.getAttribute('transform'));
            return {x, y: y + offset};
        });
        const close_ = (a, b, d) => Math.abs(a.x - b.x) <= d && Math.abs(a.y - b.y) <= d;
        const start = await position();
        // Showing a subset lays the graph out again
        await page.click('.topologygraph-picker-button');
        await page.click('.topologygraph-picker-list input[value="queue"]');
        const early = await position();
        await page.waitForTimeout(700);
        const settled = await position();
        await page.waitForTimeout(150);
        assert.ok(close_(early, start, 4), `starts where it was: ${JSON.stringify(early)} vs ${JSON.stringify(start)}`);
        assert.ok(!close_(settled, start, 5), 'ends somewhere new');
        assert.ok(close_(await position(), settled, 0.5), 'and stays there');
    } finally {
        await close();
    }
});
