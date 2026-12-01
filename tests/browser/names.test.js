// Short names: domain suffixes several hosts share are left out of the names
// drawn (on by default, names=full switches it off).
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture} = require('./harness');

const labels = page => page.evaluate(() => {
    const result = {};
    document.querySelectorAll('.topologygraph-viewport svg a').forEach(a => {
        const text = a.querySelector('text');
        const name = [...text.querySelectorAll('tspan')].pop() || text;
        result[a.getAttribute('href').slice(1)] = {label: name.textContent, title: a.querySelector('title').textContent};
    });
    return result;
});

function sample(names) {
    return {
        nodes: names.map(name => ({name, label: name, state: 0, last_check: 1, member: true, link: '#' + name})),
        links: names.slice(1).map(name => ({source: name, target: names[0]}))
    };
}

test('shared domain suffixes are left out, keeping what tells hosts apart', async () => {
    const {page, errors, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        const l = await labels(page);
        assert.equal(l['fca-nightly.alfadmz1.test.swsnet.ch'].label, 'fca-nightly.alfadmz1');
        assert.equal(l['fca-nightly.alfa2.test.swsnet.ch'].label, 'fca-nightly.alfa2');
        assert.equal(l['ra.nightly.fca.swisssign.xyz'].label, 'ra.nightly.fca.swisssign.xyz', 'a suffix only one host has stays');
        assert.equal(l.fca_nightly.label, 'fca_nightly', 'names without dots stay');
        assert.match(l['fca-nightly.alfadmz1.test.swsnet.ch'].title, /^fca-nightly\.alfadmz1\.test\.swsnet\.ch$/m,
            'the full name is in the hover text');
        assert.equal(await page.$eval('.topologygraph-short', l => l.hidden), false);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('a suffix is kept where leaving it out would make two names the same', async () => {
    const {page, close} = await open({data: sample(['a', 'a.example.com', 'b.example.com', 'c.example.net', 'c.other.net'])});
    try {
        const l = await labels(page);
        assert.equal(l['a.example.com'].label, 'a.example.com', 'would clash with "a"');
        assert.equal(l['b.example.com'].label, 'b.example.com', 'the same suffix, so kept too');
        assert.deepEqual([l['c.example.net'].label, l['c.other.net'].label], ['c.example.net', 'c.other.net'],
            'only "net" is shared, and a suffix needs two parts');
    } finally {
        await close();
    }
});

test('short names can be switched off', async () => {
    const {page, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        await page.click('.topologygraph-short input');
        await page.waitForTimeout(600);
        assert.equal((await labels(page))['fca-nightly.alfadmz1.test.swsnet.ch'].label, 'fca-nightly.alfadmz1.test.swsnet.ch');
        assert.equal(await page.evaluate(() => location.search), '?names=full');
    } finally {
        await close();
    }
    const bookmark = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}, query: '?names=full'});
    try {
        assert.equal((await labels(bookmark.page))['fca-nightly.alfa1.test.swsnet.ch'].label, 'fca-nightly.alfa1.test.swsnet.ch');
    } finally {
        await bookmark.close();
    }
});

test('no option when there is nothing to shorten', async () => {
    const {page, close} = await open({data: fixture('small')});
    try {
        assert.equal(await page.$eval('.topologygraph-short', l => l.hidden), true);
    } finally {
        await close();
    }
});
