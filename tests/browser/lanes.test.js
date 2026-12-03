// Kinds (vars.kind in front of the names) and lanes: host groups as
// horizontal bands, and segments (vars.segment) side by side with a divider.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture, drawnHosts} = require('./harness');

const view = page => page.evaluate(() => {
    const svg = document.querySelector('.topologygraph-viewport svg');
    const hosts = {};
    svg.querySelectorAll('a').forEach(a => {
        const m = /translate\(([-\d.e]+),\s*([-\d.e]+)\)/.exec(a.getAttribute("transform"));
        const text = a.querySelector('text');
        hosts[a.getAttribute('href').slice(1)] = {
            x: +m[1], y: +m[2], left: +m[1] + text.getBBox().x,
            kind: (text.querySelector('tspan.topologygraph-kind') || {}).textContent || null,
            title: a.querySelector('title').textContent
        };
    });
    const lanes = [...svg.querySelectorAll('rect.topologygraph-lane')].map((r, i) => ({
        label: svg.querySelectorAll('text.topologygraph-lane-label')[i].textContent,
        y0: +r.getAttribute('y'), y1: +r.getAttribute('y') + +r.getAttribute('height')
    }));
    const dividers = [...svg.querySelectorAll('line.topologygraph-divider')].map(l => +l.getAttribute('x1'));
    const dividerLabels = [...svg.querySelectorAll('text.topologygraph-divider-label')].map(t => t.textContent);
    return {hosts, lanes, dividers, dividerLabels};
});
const inSegment = (n, segment) => (n.groups || []).includes(segment);
const laneOf = (v, name) => (v.lanes.find(l => v.hosts[name].y > l.y0 && v.hosts[name].y < l.y1) || {}).label;

test('hosts are drawn in lanes by host group, with the same columns in every lane', async () => {
    const {page, errors, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        const v = await view(page);
        assert.deepEqual(v.lanes.map(l => l.label), ['dc1', 'dc1 + dc2', 'dc2'], 'configured order, the shared lane between');
        assert.equal(laneOf(v, 'fca-nightly.alfadmz1.test.swsnet.ch'), 'dc1');
        assert.equal(laneOf(v, 'dc2_worker_alfa2'), 'dc2');
        assert.equal(laneOf(v, 'fca_nightly'), 'dc1 + dc2', 'in neither group: in the shared lane');
        const x = name => v.hosts[name].x;
        assert.equal(x('fca-nightly.alfadmz1.test.swsnet.ch'), x('fca-nightly.alfadmz2.test.swsnet.ch'), 'endpoints share a column');
        assert.equal(x('dc1_worker_alfa1'), x('dc2_worker_alfa2'), 'workers share a column');
        assert.ok(v.lanes.every((l, i) => !i || l.y0 > v.lanes[i - 1].y1), 'bands do not overlap');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('hosts in several lane groups and hosts in none share a lane between them, unless set apart', async () => {
    const data = fixture('lanes');
    data.nodes.push({name: 'shared-lb', label: 'shared-lb', state: 0, last_check: 1, member: true, link: '#shared-lb',
        kind: 'endpoint', groups: ['dc2', 'dc1', 'amber']});
    data.links.push({source: 'fca_nightly', target: 'shared-lb'});
    const shared = await open({data, viewport: {width: 1600, height: 800}});
    const separate = await open({data: Object.assign({}, data, {lane_other: 'separate'}), viewport: {width: 1600, height: 800}});
    try {
        let v = await view(shared.page);
        assert.deepEqual(v.lanes.map(l => l.label), ['dc1', 'dc1 + dc2', 'dc2'], 'by default');
        assert.equal(laneOf(v, 'shared-lb'), 'dc1 + dc2', 'in both groups');
        assert.equal(laneOf(v, 'fca_nightly'), 'dc1 + dc2', 'in neither');
        v = await view(separate.page);
        assert.deepEqual(v.lanes.map(l => l.label), ['dc1', 'dc1 + dc2', 'dc2', 'other'], 'with lane_other = separate');
        assert.equal(laneOf(v, 'shared-lb'), 'dc1 + dc2');
        assert.equal(laneOf(v, 'fca_nightly'), 'other');
        assert.deepEqual(shared.errors.concat(separate.errors), []);
    } finally {
        await shared.close();
        await separate.close();
    }
});

test('the segments option is only offered when the hosts drawn use two segments', async () => {
    const data = fixture('lanes');
    data.nodes.forEach(n => { n.groups = (n.groups || []).filter(g => !['amber', 'green'].includes(g)); });
    const {page, close} = await open({data, viewport: {width: 1600, height: 700}});
    try {
        assert.equal(await page.$eval('.topologygraph-segments', l => l.hidden), true);
        assert.equal((await view(page)).dividers.length, 0);
    } finally {
        await close();
    }
});

test('segments sit side by side, with a divider between them', async () => {
    const {page, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        const v = await view(page);
        const data = fixture('lanes');
        assert.equal(v.dividers.length, 1);
        assert.equal(await page.textContent('.topologygraph-segment-note'), '', 'nothing to explain');
        assert.deepEqual(v.dividerLabels, ['amber', 'green']);
        const divider = v.dividers[0];
        data.nodes.filter(n => inSegment(n, 'amber')).forEach(n => assert.ok(v.hosts[n.name].x < divider, `${n.name} left of it`));
        data.nodes.filter(n => inSegment(n, 'green')).forEach(n => assert.ok(v.hosts[n.name].left > divider, `${n.name} right of it`));
    } finally {
        await close();
    }
});

test('a dependency through hosts in no segment also keeps segments apart, and is named', async () => {
    const data = fixture('lanes');
    // fca_nightly (green) depends on dc1_worker_alfa1 (green), which now
    // depends on monitoring-probe (no segment), which depends on the red ext
    data.segments = ['red', 'amber', 'green'];
    data.nodes.find(n => n.name === 'ra.nightly.fca.swisssign.xyz').groups = ['red'];
    data.nodes.find(n => n.name === 'fca_nightly_instance').groups = ['red'];
    data.links.push({source: 'monitoring-probe', target: 'dc1_worker_alfa1'});
    data.links.push({source: 'ra.nightly.fca.swisssign.xyz', target: 'monitoring-probe'});
    const {page, errors, close} = await open({data, viewport: {width: 1600, height: 700}});
    try {
        assert.equal((await view(page)).dividers.length, 0);
        assert.match(await page.textContent('.topologygraph-segment-note'),
            /^Segments not drawn: \S+ \(green\) depends on ra\.nightly\.fca\.swisssign\.xyz \(red\) via monitoring-probe( and \d+ more)? \u00b7 $/);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('three segments get two dividers, red furthest left', async () => {
    const data = fixture('lanes');
    data.segments = ['red', 'amber', 'green', 'blue'];
    // The instance and the external name face the internet (the instance is
    // in amber too: the leftmost segment counts)
    data.nodes.find(n => n.name === 'fca_nightly_instance').groups = ['red', 'amber'];
    data.nodes.find(n => n.name === 'ra.nightly.fca.swisssign.xyz').groups = ['red'];
    const {page, errors, close} = await open({data, viewport: {width: 1700, height: 700}});
    try {
        const v = await view(page);
        assert.deepEqual(v.dividerLabels, ['red', 'amber', 'amber', 'green']);
        const [first, second] = v.dividers.sort((a, b) => a - b);
        const segmentOf = n => ['red', 'amber', 'green'].find(g => inSegment(n, g));
        const xs = segment => data.nodes.filter(n => segmentOf(n) === segment).map(n => v.hosts[n.name]);
        assert.ok(xs('red').every(h => h.x < first), 'red left of the first divider');
        assert.ok(xs('amber').every(h => h.left > first && h.x < second), 'amber between them');
        assert.ok(xs('green').every(h => h.left > second), 'green right of the second');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('no divider when the segments cannot be kept apart', async () => {
    const data = fixture('lanes');
    // An amber host depending on a green one can't sit left of it
    data.links.push({source: 'fca-nightly.alfa2.test.swsnet.ch', target: 'ra.nightly.fca.swisssign.xyz'});
    data.nodes.find(n => n.name === 'fca-nightly.alfa2.test.swsnet.ch').groups = ['dc2', 'amber'];
    data.links.push({source: 'fca_nightly', target: 'fca-nightly.alfa2.test.swsnet.ch'});
    const {page, errors, close} = await open({data, viewport: {width: 1600, height: 700}});
    try {
        const v = await view(page);
        assert.equal(v.dividers.length, 0);
        assert.equal(v.lanes.length, 3, 'lanes still drawn');
        assert.equal(await page.textContent('.topologygraph-segment-note'),
            'Segments not drawn: dc2_worker_alfa2 (green) depends on fca-nightly.alfa2.test.swsnet.ch (amber) \u00b7 ',
            'and the bottom bar says why');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('lanes and segments are switched separately', async () => {
    const {page, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    const toggle = async name => {
        await page.click(`.topologygraph-${name} input`);
        await page.waitForTimeout(600);
    };
    try {
        assert.equal(await page.$eval('.topologygraph-lanes', l => l.hidden), false);
        assert.equal(await page.$eval('.topologygraph-segments', l => l.hidden), false);

        await toggle('lanes');
        let v = await view(page);
        assert.deepEqual([v.lanes.length, v.dividers.length], [0, 1], 'lanes off: the divider stays');
        assert.equal(await page.evaluate(() => location.search), '?lanes=off');

        await toggle('segments');
        v = await view(page);
        assert.deepEqual([v.lanes.length, v.dividers.length], [0, 0], 'both off');
        assert.equal(await page.evaluate(() => location.search), '?lanes=off&segments=off');

        await toggle('lanes');
        v = await view(page);
        assert.deepEqual([v.lanes.length, v.dividers.length], [3, 0], 'segments off: the lanes stay');
        assert.equal(await page.evaluate(() => location.search), '?segments=off');

    } finally {
        await close();
    }
});

test('a bookmark can switch off either', async () => {
    const lanesOff = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}, query: '?lanes=off'});
    const segmentsOff = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}, query: '?segments=off'});
    try {
        const a = await view(lanesOff.page), b = await view(segmentsOff.page);
        assert.deepEqual([a.lanes.length, a.dividers.length, b.lanes.length, b.dividers.length], [0, 1, 3, 0]);
        assert.equal(await lanesOff.page.$eval('.topologygraph-lanes input', i => i.checked), false);
        assert.equal(await segmentsOff.page.$eval('.topologygraph-segments input', i => i.checked), false);
    } finally {
        await lanesOff.close();
        await segmentsOff.close();
    }
});

test('kinds are shown in front of the names only when asked for', async () => {
    const plain = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        const v = await view(plain.page);
        assert.equal(v.hosts.fca_nightly.kind, null, 'off by default');
        assert.match(v.hosts.fca_nightly.title, /^kind: project$/m, 'but in the hover text');
        assert.match(v.hosts.fca_nightly.title, /^segment: green$/m, 'from its host group');
        await plain.page.click('.topologygraph-picker-button');
        await plain.page.fill('.topologygraph-picker-head input', 'instance');
        const listed = await plain.page.$$eval('.topologygraph-picker-list label:not([hidden])', ls => ls.map(l => l.textContent.trim()));
        assert.deepEqual(listed.sort(), ['fca_nightly_instance', 'monitoring-probe'], 'the host filter matches kinds');
        await plain.page.keyboard.press('Escape');
        await plain.page.click('.topologygraph-kinds input');
        await plain.page.waitForTimeout(600);
        assert.equal((await view(plain.page)).hosts['fca-nightly.alfadmz1.test.swsnet.ch'].kind, 'endpoint / ');
        assert.equal(await plain.page.evaluate(() => location.search), '?kind=show');
    } finally {
        await plain.close();
    }
});

test('without kinds, lanes or segments, no toggle is offered and nothing changes', async () => {
    const data = fixture('small');
    const {page, close} = await open({data});
    try {
        assert.equal(await page.$eval('.topologygraph-kinds', l => l.hidden), true);
        assert.equal(await page.$eval('.topologygraph-lanes', l => l.hidden), true);
        assert.equal(await page.$eval('.topologygraph-segments', l => l.hidden), true);
        const v = await view(page);
        assert.deepEqual([v.lanes.length, v.dividers.length], [0, 0]);
        assert.equal((await drawnHosts(page)).length, data.nodes.length);
    } finally {
        await close();
    }
});

const tints = page => page.$$eval('rect.topologygraph-segment-tint', rects => rects.map(r => ({
    segment: r.getAttribute('data-segment'), fill: r.getAttribute('fill'), opacity: r.getAttribute('fill-opacity'),
    clipped: !!r.parentNode.getAttribute('clip-path'),
    x0: +r.getAttribute('x'), x1: +r.getAttribute('x') + +r.getAttribute('width'),
    y0: +r.getAttribute('y'), y1: +r.getAttribute('y') + +r.getAttribute('height')
})));

test('segments are tinted in pastel within each lane', async () => {
    const {page, errors, close} = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}});
    try {
        const t = await tints(page);
        const v = await view(page);
        assert.equal(t.length, 2 * 3, 'amber and green, in each of the three lanes');
        assert.deepEqual([...new Set(t.map(x => x.segment + ' ' + x.fill))].sort(), ['amber #f5a524', 'green #30a46c']);
        assert.ok(t.every(x => x.opacity === '0.08' && x.clipped), 'light, and clipped to the lane outline');
        assert.ok(t.every(x => v.lanes.some(l => x.y0 >= l.y0 - 0.5 && x.y1 <= l.y1 + 0.5)), 'only inside the lanes');
        const divider = v.dividers[0];
        assert.ok(t.filter(x => x.segment === 'amber').every(x => Math.abs(x.x1 - divider) < 0.5), 'amber up to the divider');
        assert.ok(t.filter(x => x.segment === 'green').every(x => Math.abs(x.x0 - divider) < 0.5), 'green from it');
        // The name plates take the tinted colour, so they don't show as patches
        const plate = await page.$eval('a[href="#fca_nightly"] rect.topologygraph-label-plate', r => r.getAttribute('fill'));
        assert.notEqual(plate, await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('no tints without a divider, nor for segments of other names', async () => {
    const off = await open({data: fixture('lanes'), viewport: {width: 1600, height: 700}, query: '?segments=off'});
    const other = fixture('lanes');
    other.segments = ['outside', 'inside'];
    other.nodes.forEach(n => { n.groups = (n.groups || []).map(g => ({amber: 'outside', green: 'inside'})[g] || g); });
    const named = await open({data: other, viewport: {width: 1600, height: 700}});
    try {
        assert.equal((await tints(off.page)).length, 0, 'segments off');
        assert.equal((await view(named.page)).dividers.length, 1, 'still a divider');
        assert.equal((await tints(named.page)).length, 0, 'but no tint for "outside" and "inside"');
    } finally {
        await off.close();
        await named.close();
    }
});

test('hosts in no segment are not tinted, and say so', async () => {
    const data = fixture('lanes');
    // core-router: in no segment, a parent of both gateways, so it sits
    // right of the green hosts; monitoring-probe: in no segment, far left
    data.nodes.push({name: 'core-router', label: 'core-router', state: 0, last_check: 1, member: true, link: '#core-router', groups: []});
    data.links.push({source: 'core-router', target: 'fca-nightly.alfa1.test.swsnet.ch'},
        {source: 'core-router', target: 'fca-nightly.alfa2.test.swsnet.ch'});
    // (the instance and ext in no segment either, so amber starts at the endpoints)
    ['fca_nightly_instance', 'ra.nightly.fca.swisssign.xyz'].forEach(name => {
        data.nodes.find(n => n.name === name).groups = [];
    });
    const {page, errors, close} = await open({data, viewport: {width: 1700, height: 700}});
    try {
        const t = await tints(page);
        const v = await view(page);
        assert.ok(t.length > 0);
        for (const name of ['monitoring-probe', 'core-router']) {
            const host = v.hosts[name];
            assert.ok(!t.some(x => host.x > x.x0 && host.left < x.x1 && host.y > x.y0 && host.y < x.y1), `${name} is outside every tint`);
            assert.match(host.title, /^segment: none$/m);
        }
        assert.match(v.hosts.fca_nightly.title, /^segment: green$/m);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('hosts of one kind line up per segment, so segments stay apart', async () => {
    // A green cluster with three green projects (each over a green worker)
    // and two amber projects (one over an amber endpoint, one over nothing).
    // Lining all five projects up would pull the amber ones into the green
    // projects' column.
    const n = (name, kind, segment) => ({name, label: name, state: 0, last_check: 1, member: true, link: '#' + name, kind, groups: [segment]});
    const L = (source, target) => ({source, target});
    const data = {
        nodes: [n('cluster', 'cluster', 'green'),
            n('g1', 'project', 'green'), n('g2', 'project', 'green'), n('g3', 'project', 'green'),
            n('w1', 'worker', 'green'), n('w2', 'worker', 'green'), n('w3', 'worker', 'green'),
            n('a1', 'project', 'amber'), n('a2', 'project', 'amber'), n('e1', 'endpoint', 'amber')],
        links: [L('cluster', 'g1'), L('cluster', 'g2'), L('cluster', 'g3'), L('g1', 'w1'), L('g2', 'w2'), L('g3', 'w3'),
            L('cluster', 'a1'), L('cluster', 'a2'), L('a1', 'e1')],
        segments: ['red', 'amber', 'green', 'blue']
    };
    const {page, errors, close} = await open({data, viewport: {width: 1400, height: 700}});
    try {
        const v = await view(page);
        assert.equal(await page.textContent('.topologygraph-segment-note'), '', 'no conflict');
        assert.equal(v.dividers.length, 1, 'a divider');
        assert.ok((await tints(page)).length > 0, 'and tints');
        assert.equal(v.hosts.a1.x, v.hosts.a2.x, 'the amber projects line up with each other');
        assert.ok(v.hosts.a1.x < v.dividers[0] && v.hosts.g1.left > v.dividers[0], 'on their own side');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('a graph with hosts of only one segment is tinted too', async () => {
    const n = name => ({name, label: name, state: 0, last_check: 1, member: true, link: '#' + name, groups: ['green', 'dc1']});
    const data = {
        nodes: ['cluster', 'p1', 'p2'].map(n),
        links: [{source: 'cluster', target: 'p1'}, {source: 'cluster', target: 'p2'}],
        segments: ['red', 'amber', 'green', 'blue']
    };
    const {page, errors, close} = await open({data});
    try {
        const t = await tints(page);
        assert.deepEqual([...new Set(t.map(x => x.segment))], ['green']);
        assert.equal((await view(page)).dividers.length, 0, 'no divider, nothing to divide');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('hosts without parents stay in their segment, and the tints do not overlap', async () => {
    // As on the xray1 page: a green cluster with five projects (two over
    // green endpoints), two hubble endpoints without parents or children
    // (one amber, one green), and amber masters on the left
    const n = (name, kind, segment) => ({name, label: name, state: 0, last_check: 1, member: true, link: '#' + name, kind, groups: [segment, 'dc1']});
    const L = (source, target) => ({source, target});
    const data = {
        nodes: [n('xray1', 'cluster', 'green'),
            ...['cookiedump-lab', 'infra-elastic', 'operators', 'infra-monitoring', 'infrastructure'].map(p => n(p, 'project', 'green')),
            n('alertmanager', 'endpoint', 'green'), n('traefik', 'endpoint', 'green'),
            n('hubble.xray1', 'endpoint', 'green'), n('hubble.xraydmz1', 'endpoint', 'amber'),
            n('masters', 'masters', 'amber'), n('master1', 'master', 'amber'), n('master2', 'master', 'amber')],
        links: [...['cookiedump-lab', 'infra-elastic', 'operators', 'infra-monitoring', 'infrastructure'].map(p => L('xray1', p)),
            L('infra-monitoring', 'alertmanager'), L('infrastructure', 'traefik'),
            L('master1', 'masters'), L('master2', 'masters')],
        lanes: ['dc1', 'dc2'],
        segments: ['red', 'amber', 'green', 'blue']
    };
    const {page, errors, close} = await open({data, viewport: {width: 1400, height: 700}});
    try {
        const v = await view(page);
        assert.equal(v.dividers.length, 1);
        const divider = v.dividers[0];
        assert.ok(v.hosts['hubble.xraydmz1'].x < divider, 'the amber hubble left of the divider');
        assert.ok(v.hosts['hubble.xray1'].left > divider, 'the green hubble right of it');
        const projects = ['cookiedump-lab', 'infra-elastic', 'operators', 'infra-monitoring', 'infrastructure'];
        assert.equal(new Set(projects.map(p => v.hosts[p].x)).size, 1, 'all five projects in one column');
        const t = await tints(page);
        const amber = t.filter(x => x.segment === 'amber'), green = t.filter(x => x.segment === 'green');
        assert.ok(amber.length && green.length);
        assert.ok(Math.max(...amber.map(x => x.x1)) <= Math.min(...green.map(x => x.x0)) + 0.5, 'amber and green tints do not overlap');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});
