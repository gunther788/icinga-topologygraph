(function (Icinga) {


    var Topologygraph = function (module) {
        this.module = module;
        this.initialize();
        this.module.icinga.logger.debug('Topologygraph module loaded');
    };

    function rgbToHex(rgb) {
        const match = rgb.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!match) {
            return null;
        }
        const toHex = (n) => ('0' + parseInt(n).toString(16)).slice(-2);
        return `#${toHex(match[1])}${toHex(match[2])}${toHex(match[3])}`;
    }

    // Colours as Icinga Web uses them
    const COLOURS = {
        up: "#44bb77",
        down: "#ff5566",
        unreachable: "#aa44ff",
        pending: "#77aaff",
        unknownHost: "#dbdbdb",
        warning: "#ffaa44",
        critical: "#ff5566",
        unknown: "#aa44ff",
        edge: "#00c3ed",
        // Arrows with a host outside the group at either end: a gray with the
        // same lightness (relative luminance) as the blue above, drawn at the
        // same width and opacity, so neither looks bolder
        edgeOutside: "#adb3bc"
    };

    function stateName(node) {
        if (node.state === null || node.state === undefined) return "unknown";
        if (!node.last_check || node.last_check <= 0) return "pending";
        if (node.state === 0) return "up";
        // Down only because a parent is down
        return node.reachable === false ? "unreachable" : "down";
    }

    function stateColor(node) {
        switch (stateName(node)) {
            case "up": return COLOURS.up;
            case "down": return COLOURS.down;
            case "unreachable": return COLOURS.unreachable;
            case "pending": return COLOURS.pending;
            default: return COLOURS.unknownHost;
        }
    }

    // A host problem (down or unreachable)
    function isProblem(node) {
        const state = stateName(node);
        return state === "down" || state === "unreachable";
    }

    // A problem someone already knows about: acknowledged or in downtime
    function isHandled(node) {
        return isProblem(node) && !!(node.acknowledged || node.in_downtime);
    }

    // Synthetic hosts aggregating others (vars.synthetic.members and .mode):
    // "2 of 3 · 2 up" -- members needed of all, and how many are up
    // Healthy members: the aggregator's count when it sent one
    function healthyCount(aggregate) {
        return typeof aggregate.healthy === "number" ? aggregate.healthy : aggregate.up.length;
    }

    function aggregateText(aggregate, upCount = healthyCount(aggregate)) {
        const needed = aggregate.needed === null ? aggregate.total + " members" : aggregate.needed + " of " + aggregate.total;
        return needed + " \u00b7 " + upCount + " up";
    }

    // ok: every member up; degraded: some aren't, but enough are; failed:
    // fewer are up than needed
    // As the aggregator decides it: failed when fewer members are healthy
    // than needed (a member down in a downtime counts as healthy), degraded
    // while any member isn't OK (down, unknown, or in a downtime), else ok
    function aggregateHealth(aggregate) {
        const healthy = healthyCount(aggregate);
        if (aggregate.needed !== null && healthy < aggregate.needed) return "failed";
        const notOk = typeof aggregate.not_ok === "number" ? aggregate.not_ok : aggregate.total - aggregate.up.length;
        return notOk > 0 || healthy < aggregate.total ? "degraded" : "ok";
    }

    // Down, but in a downtime: planned work. The aggregator counts such a
    // member as healthy (though not OK); the graph draws it like Icinga Web
    // draws downtimes, in a lighter shade
    function inPlannedDowntime(node) {
        return !!node && isProblem(node) && !!node.in_downtime;
    }

    // A host drawn for several host objects (sources): a dot each, this far
    // apart, between its name and its own dot
    const SOURCE_STEP = 20;
    const extraSources = n => n.sources ? n.sources.length - 1 : 0;

    // Room for the badge left of a synthetic host's name, at its widest
    const BADGE_FONT = 10;
    const BADGE_GAP = 6;
    function badgeWidth(ctx, aggregate) {
        ctx.font = BADGE_FONT + "px sans-serif";
        return ctx.measureText(aggregateText(aggregate, aggregate.total)).width + 8;
    }

    // One line describing a host's services for the hover text; notifiedOnly
    // when services with notifications disabled are left out
    function servicesText(services, notifiedOnly) {
        const what = notifiedOnly ? "services with notifications" : "services";
        if (services === null || services === undefined) return "services: not available";
        if (!services.total) return what + ": none";
        const parts = ["critical", "warning", "unknown", "pending"]
            .filter(state => services[state])
            .map(state => services[state] + " " + state);
        const problems = services.critical + services.warning + services.unknown;
        if (problems > services.unhandled) parts.push((problems - services.unhandled) + " handled");
        return what + ": " + services.total + (parts.length ? " (" + parts.join(", ") + ")" : ", all OK");
    }

    // How often to fetch fresh host states while the page is visible, unless
    // the server says otherwise (the module's "Refresh interval" setting)
    const REFRESH_MS = 15000;
    const refreshInterval = data => data && data.refresh >= 5 ? data.refresh * 1000 : REFRESH_MS;

    /**
     * Everything that affects the layout (hosts, their labels and group
     * membership, and the dependencies), but not host states. If this is
     * unchanged, a refresh only needs to recolour the existing drawing.
     */
    function structureOf(data) {
        const nodes = (data.nodes || []).map(n => [
            n.name, n.label, !!(n.member !== undefined ? n.member : n.synthetic), n.link,
            n.aggregate ? [n.aggregate.mode, n.aggregate.needed, n.aggregate.members] : null,
            n.kind || null, (n.groups || []).join(","),
            n.sources ? n.sources.map(source => source.name) : null
        ]).sort();
        const links = (data.links || []).map(l => [l.source, l.target, l.redundancy_group || ""]).sort();
        return JSON.stringify([nodes, links]);
    }

    /**
     * Each host's level: its distance from the hosts without children on the
     * left. Hosts without children are level 0, and a parent sits one level
     * past its deepest child, so parents with the same children always share
     * a level and every arrow points to a higher one.
     *
     * rankOf (optional) gives a host's segment as an index into the segments
     * from left to right (e.g. amber 0, green 1), or -1 for none. Hosts of a
     * later segment are then pushed to levels past every host of the earlier
     * ones, so a straight divider fits between them. If that can't work (a host
     * of an earlier segment depends on one of a later segment), the plain
     * levels are kept and `separated` is false.
     *
     * Returns {level: Map, highest, separated}.
     */
    function assignLevels(nodes, links, rankOf = null) {
        const names = new Set(nodes.map(n => n.name));
        const children = new Map(nodes.map(n => [n.name, []]));
        const parents = new Map(nodes.map(n => [n.name, []]));
        links.forEach(l => {
            if (names.has(l.source) && names.has(l.target)) {
                children.get(l.source).push(l.target);
                parents.get(l.target).push(l.source);
            }
        });
        // Hosts of one kind (vars.kind) line up: a host moves right into the
        // rightmost level its kind is in, as far as that stays left of all its
        // parents; never left. E.g. a
        // project nothing depends on joins the other projects instead of
        // sitting with the endpoints. Kinds line up per segment, so amber
        // projects and green projects keep to their own sides.
        const kindOf = new Map(nodes.map(n => [n.name,
            n.kind ? n.kind + "\u0001" + (rankOf ? rankOf(n) : -1) : null]));
        const alignKinds = level => {
            const counts = new Map(); // kind -> level -> hosts
            level.forEach((value, name) => {
                const kind = kindOf.get(name);
                if (!kind) return;
                if (!counts.has(kind)) counts.set(kind, new Map());
                counts.get(kind).set(value, (counts.get(kind).get(value) || 0) + 1);
            });
            nodes.forEach(n => {
                const kind = kindOf.get(n.name);
                if (!kind) return;
                const limit = Math.min(Infinity, ...parents.get(n.name).map(p => level.get(p))) - 1;
                // The rightmost level of its kind that stays left of its parents
                const target = Math.max(-Infinity, ...[...counts.get(kind).keys()].filter(value => value <= limit));
                if (target > level.get(n.name)) level.set(n.name, target);
            });
            return level;
        };
        const compute = floor => {
            const level = new Map();
            const visiting = new Set();
            const levelOf = name => {
                if (level.has(name)) return level.get(name);
                // Icinga rejects dependency cycles, but don't hang if one slips through
                if (visiting.has(name)) return 0;
                visiting.add(name);
                const value = Math.max(Math.max(-1, ...children.get(name).map(levelOf)) + 1, floor(name));
                visiting.delete(name);
                level.set(name, value);
                return value;
            };
            nodes.forEach(n => levelOf(n.name));
            return alignKinds(level);
        };
        const plain = compute(() => 0);
        const result = level => ({level, highest: Math.max(0, ...level.values())});
        const ranks = rankOf ? nodes.map(n => rankOf(n)).filter(r => r >= 0) : [];
        if (new Set(ranks).size < 2) return Object.assign(result(plain), {separated: false});

        // Raise the floor of each segment past the levels of the earlier ones
        // until nothing moves
        const segmentCount = Math.max(...ranks) + 1;
        const rank = new Map(nodes.map(n => [n.name, rankOf(n)]));
        let floors = new Array(segmentCount).fill(0);
        let level = plain;
        for (let round = 0; round < nodes.length + 2; round++) {
            const highestIn = new Array(segmentCount).fill(-1);
            level.forEach((value, name) => {
                const r = rank.get(name);
                if (r >= 0) highestIn[r] = Math.max(highestIn[r], value);
            });
            const next = floors.map((_, r) => r ? Math.max(...highestIn.slice(0, r)) + 1 : 0);
            if (next.every((value, r) => value === floors[r])) break;
            floors = next;
            level = compute(name => rank.get(name) >= 0 ? floors[rank.get(name)] : 0);
        }
        // Check: every segment strictly right of the earlier ones
        const lowestIn = new Array(segmentCount).fill(Infinity), highestIn = new Array(segmentCount).fill(-Infinity);
        level.forEach((value, name) => {
            const r = rank.get(name);
            if (r < 0) return;
            lowestIn[r] = Math.min(lowestIn[r], value);
            highestIn[r] = Math.max(highestIn[r], value);
        });
        const used = [...new Set(ranks)].sort((a, b) => a - b);
        const separated = used.every((r, i) => !i || lowestIn[r] > highestIn[used[i - 1]]);
        return Object.assign(result(separated ? level : plain), {
            separated,
            conflicts: separated ? [] : segmentConflicts(nodes, links, rank)
        });
    }

    /**
     * Why segments can't be kept apart: a host of a later segment that depends,
     * directly or through hosts in no segment, on a host of an earlier segment
     * (which would have to sit both right and left of it).
     *
     * Returns [{child, parent, via}] (via: the hosts in between), at most one
     * per host of a later segment.
     */
    function segmentConflicts(nodes, links, rank) {
        const parents = new Map(nodes.map(n => [n.name, []]));
        links.forEach(l => {
            if (parents.has(l.target) && rank.has(l.source)) parents.get(l.target).push(l.source);
        });
        const conflicts = [];
        nodes.forEach(n => {
            const own = rank.get(n.name);
            if (own < 0) return;
            // Breadth first up the parents, through hosts without a segment
            const seen = new Set([n.name]);
            const queue = parents.get(n.name).map(p => ({name: p, via: []}));
            while (queue.length) {
                const {name, via} = queue.shift();
                if (seen.has(name)) continue;
                seen.add(name);
                const r = rank.get(name);
                if (r >= 0 && r < own) {
                    conflicts.push({child: n.name, parent: name, via});
                    return;
                }
                if (r < 0) parents.get(name).forEach(p => queue.push({name: p, via: via.concat(name)}));
            }
        });
        return conflicts;
    }

    /**
     * Lay out a directed acyclic graph in columns (children left, parents right).
     *
     * Each node's level is its distance from the hosts without children on the
     * left (the longest chain of children below it), so parents with the same
     * level share a column, and a host always sits to the right of all of its
     * children. Rows are ordered with a few barycenter sweeps to reduce
     * crossing edges.
     */
    function layout(nodes, links, options = {}) {
        const byName = new Map(nodes.map(n => [n.name, n]));
        const parents = new Map(nodes.map(n => [n.name, []]));
        const children = new Map(nodes.map(n => [n.name, []]));

        links.forEach(l => {
            if (!byName.has(l.source) || !byName.has(l.target)) return;
            children.get(l.source).push(l.target);
            parents.get(l.target).push(l.source);
        });

        // Columns are numbered from the right (column 0 is the rightmost), so a
        // host's column is the highest level minus its own (see assignLevels)
        // (options.level and options.highest: levels worked out for a larger
        // graph, e.g. all lanes, so every lane has the same columns)
        const {level, highest} = options.level ? options : assignLevels(nodes, links);
        const layer = new Map(nodes.map(n => [n.name, highest - level.get(n.name)]));

        const layerCount = highest + 1;
        const columns = Array.from({length: layerCount}, () => []);
        nodes
            .slice()
            .sort((a, b) => d3.ascending(a.label, b.label))
            .forEach(n => columns[layer.get(n.name)].push(n.name));

        const position = new Map();
        const reindex = () => columns.forEach(col => col.forEach((name, i) => position.set(name, i)));
        reindex();

        const barycenter = (name, neighbours) => {
            const list = neighbours.get(name);
            if (!list.length) return position.get(name);
            return d3.mean(list, n => position.get(n));
        };

        for (let sweep = 0; sweep < 4; sweep++) {
            for (let i = 1; i < layerCount; i++) {
                columns[i].sort((a, b) => barycenter(a, parents) - barycenter(b, parents));
                columns[i].forEach((name, idx) => position.set(name, idx));
            }
            for (let i = layerCount - 2; i >= 0; i--) {
                columns[i].sort((a, b) => barycenter(a, children) - barycenter(b, children));
                columns[i].forEach((name, idx) => position.set(name, idx));
            }
        }

        return {columns, layer, position, layerCount};
    }

    /**
     * Whether a link is a synthetic host's member meeting it (the aggregator's
     * Member dependency puts those in redundancy groups too; they are boxed and
     * drawn as membership, not as alternatives)
     */
    function isMembership(nodes, link) {
        const child = nodes.find(n => n.name === link.target);
        return !!(child && child.aggregate && child.aggregate.members.includes(link.source));
    }

    /**
     * Track the redundancy group of the links drawn as one edge: kept only
     * while every link behind the edge is in the same group (then the edge
     * is one of the alternatives; otherwise its parents are required).
     */
    function mergeRedundancy(edge, link) {
        const group = link.redundancy_group || null;
        if (!("redundancy" in edge)) edge.redundancy = group;
        else if (edge.redundancy !== group) edge.redundancy = null;
    }

    /**
     * Hosts that have parents (or, with withoutParents, any hosts) and share
     * exactly the same parents and the same children with at least one other
     * host: drawn together in one box, with
     * one arrow from each parent into the box and one from the box to each
     * child. Returns arrays of names, each sorted.
     */
    function siblingGroups(names, parentsOf, childrenOf, withoutParents = false, columnOf = null) {
        const byKey = new Map();
        names.forEach(name => {
            const parents = parentsOf.get(name) || [];
            if (!parents.length && !withoutParents) return;
            // Only hosts in the same column: the same parents and children
            // don't always mean the same level (segments, kinds), and a box
            // can't span columns
            const key = (columnOf ? columnOf.get(name) : "") + "\u0002"
                + parents.slice().sort().join("\0") + "\u0001" + (childrenOf.get(name) || []).slice().sort().join("\0");
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(name);
        });
        return [...byKey.values()].filter(group => group.length > 1).map(group => group.sort((a, b) => d3.ascending(a, b)));
    }

    // Drawing constants. BASE spacing is the tightest layout; it is widened to
    // fill the window when there is room (see computeLayout).
    const FONT_SIZE = 12;
    const BASE = {rowHeight: 24, columnGap: 90, subColumnGap: 40};
    const PADDING = 16;
    // Circle centre to the end of its label (labels sit left of the dot); the
    // label's plate stays clear of the service ring (radius 8.5, 2px wide)
    const LABEL_OFFSET = 15;
    const BOX_PAD_X = 6;

    /**
     * Place a column of hosts (in this order) as close as possible to their
     * target heights, keeping at least `gap` between neighbours: least squares
     * under the ordering constraint, solved by pool-adjacent-violators on
     * y[i] - i * gap. gap can also be an array of each host's minimum offset
     * from the first one, for uneven gaps. The result is shifted to stay
     * within [lo, hi] if it can.
     */
    function alignColumn(targets, gap, lo, hi) {
        const off = i => Array.isArray(gap) ? gap[i] : i * gap;
        const blocks = [];
        targets.forEach((t, i) => {
            blocks.push({sum: t - off(i), count: 1});
            while (blocks.length > 1) {
                const b = blocks[blocks.length - 1], a = blocks[blocks.length - 2];
                if (a.sum / a.count <= b.sum / b.count) break;
                blocks.pop();
                a.sum += b.sum;
                a.count += b.count;
            }
        });
        const ys = [];
        blocks.forEach(b => {
            for (let k = 0; k < b.count; k++) ys.push(b.sum / b.count + off(ys.length));
        });
        if (!ys.length) return ys;
        let shift = 0;
        if (ys[0] < lo) shift = lo - ys[0];
        else if (ys[ys.length - 1] > hi) shift = Math.max(lo - ys[0], hi - ys[ys.length - 1]);
        return ys.map(y => y + shift);
    }

    /**
     * Lay out the graph for a viewport of size avail ({width, height}).
     *
     * Hosts keep their dependency level (column). The rightmost level (hosts
     * with no parents) is wrapped into side-by-side sub-columns, with hosts that
     * are parents of the same children kept together as one boxed group.
     * Further left, hosts with the same parents and children are boxed too
     * (see siblingGroups) and move as one block. The
     * height of those sub-columns is chosen so the diagram's shape matches the
     * viewport's, then rows are ordered to minimise crossing arrows, and finally
     * the gaps are widened so the diagram fills the viewport at 100%.
     *
     * Returns {coords, boxes, edges, width, height, top}.
     */
    function computeLayout(nodes, links, avail, options = {}) {
        const {columns, layerCount} = layout(nodes, links, options);

        const nodeNames = new Set(nodes.map(n => n.name));
        const validLinks = links.filter(l => nodeNames.has(l.source) && nodeNames.has(l.target));
        const childrenOf = new Map(nodes.map(n => [n.name, []]));
        const parentsOf = new Map(nodes.map(n => [n.name, []]));
        validLinks.forEach(l => {
            childrenOf.get(l.source).push(l.target);
            parentsOf.get(l.target).push(l.source);
        });
        const rightmost = new Set(columns[0]);
        // Boxes are formed from all of a host's parents and children, also
        // those outside this graph (options.allLinks: the other lanes), so an
        // arrow from a box to another lane belongs to every host in it
        const groupParentsOf = new Map(nodes.map(n => [n.name, []]));
        const groupChildrenOf = new Map(nodes.map(n => [n.name, []]));
        (options.allLinks || validLinks).forEach(l => {
            if (groupChildrenOf.has(l.source)) groupChildrenOf.get(l.source).push(l.target);
            if (groupParentsOf.has(l.target)) groupParentsOf.get(l.target).push(l.source);
        });
        // Alternative parents (in a redundancy group) each keep their own
        // arrow, so they are never boxed with others
        const alternative = new Set(validLinks.filter(l => l.redundancy_group && !isMembership(nodes, l)).map(l => l.source));
        // Hosts further left with the same parents and children share a box
        const siblingOf = new Map();
        // (hosts without parents in a level further left too; those in the
        // rightmost column are grouped below)
        const columnOf = new Map();
        columns.forEach((names, col) => names.forEach(name => columnOf.set(name, col)));
        siblingGroups(nodes.map(n => n.name).filter(name => !alternative.has(name) && !rightmost.has(name)),
            groupParentsOf, groupChildrenOf, true, columnOf).forEach(names => {
            const group = {names, children: childrenOf.get(names[0]).slice()};
            names.forEach(name => siblingOf.set(name, group));
        });
        // Keep each sibling group together in a level's row order
        const cluster = names => {
            const out = [];
            const done = new Set();
            names.forEach(name => {
                const group = siblingOf.get(name);
                if (!group) out.push(name);
                else if (!done.has(group)) {
                    done.add(group);
                    out.push(...group.names);
                }
            });
            return out;
        };

        // Measure labels so each column leaves room for its text
        const labelWidth = measureLabels(nodes);
        const widest = names => Math.max(0, ...names.map(name => labelWidth.get(name)));
        // A left level's width: its widest name, or the width every lane uses
        const columnWidth = (col, names) => Math.max(widest(names), (options.columnWidths || [])[col] || 0);

        // Rightmost hosts grouped by their exact set of children
        const groupsByKey = new Map();
        columns[0].forEach(name => {
            const key = groupChildrenOf.get(name).slice().sort().join("\0") + (alternative.has(name) ? "\u0002" + name : "");
            if (!groupsByKey.has(key)) groupsByKey.set(key, []);
            groupsByKey.get(key).push(name);
        });
        const rawGroups = [];
        // Groups without children here go last, one box per group
        const looseGroups = [];
        groupsByKey.forEach(names => {
            names.sort((a, b) => d3.ascending(a, b));
            const children = childrenOf.get(names[0]).slice();
            if (children.length) rawGroups.push({names, children});
            else looseGroups.push(names);
        });
        const looseChunks = rows => [].concat(...looseGroups.map(names => {
            const chunks = [];
            for (let i = 0; i < names.length; i += rows) chunks.push(names.slice(i, i + rows));
            return chunks;
        }));

        // Choose the height of the rightmost sub-columns (in rows). Estimate the
        // diagram's size for each candidate and take the one that shows it
        // largest (up to 100%) in the viewport; among those that fit at 100%,
        // the one whose shape is closest to the viewport's.
        const otherMax = Math.max(0, ...columns.slice(1).map(c => c.length));
        let leftWidth = 0;
        for (let col = layerCount - 1; col >= 1; col--) {
            leftWidth += columnWidth(col, columns[col]) + LABEL_OFFSET + BASE.columnGap;
        }
        const estimate = rows => {
            const subs = [];
            let current = null;
            rawGroups.forEach(group => {
                for (let i = 0; i < group.names.length; i += rows) {
                    const piece = group.names.slice(i, i + rows);
                    const need = (current && current.used ? 1 : 0) + piece.length;
                    if (!current || current.used + need > rows) {
                        current = {used: 0, names: []};
                        subs.push(current);
                    }
                    current.used += current.used ? 1 + piece.length : piece.length;
                    current.names.push(...piece);
                }
            });
            looseChunks(rows).forEach(chunk => subs.push({used: chunk.length, names: chunk}));
            const rightWidth = d3.sum(subs, s => widest(s.names) + LABEL_OFFSET)
                + Math.max(0, subs.length - 1) * BASE.subColumnGap;
            const usedRows = Math.max(otherMax, ...subs.map(s => s.used));
            return {
                linkedSubColumns: subs.length - looseChunks(rows).length,
                width: PADDING + leftWidth + rightWidth + 5 + BOX_PAD_X + PADDING,
                height: 2 * PADDING + Math.max(0, usedRows - 1) * BASE.rowHeight + 8
            };
        };
        const neededRows = d3.sum(rawGroups, g => g.names.length) + Math.max(0, rawGroups.length - 1);
        const lowest = Math.max(layerCount > 1 ? otherMax : 1, 2);
        const highest = Math.min(Math.max(lowest, neededRows, ...looseGroups.map(names => names.length)), lowest + 400);
        let maxRows = lowest;
        if (avail && avail.width > 0 && avail.height > 0) {
            const targetAspect = avail.width / avail.height;
            let best = null;
            for (let rows = lowest; rows <= highest; rows++) {
                const e = estimate(rows);
                const scale = Math.min(1, avail.width / e.width, avail.height / e.height);
                const aspectError = Math.abs(Math.log((e.width / e.height) / targetAspect));
                if (!best || scale > best.scale + 1e-6
                    || (Math.abs(scale - best.scale) <= 1e-6 && aspectError < best.aspectError)) {
                    best = {rows, scale, aspectError};
                }
            }
            maxRows = best.rows;
        } else {
            maxRows = layerCount > 1 ? Math.max(otherMax, 8) : Math.max(8, Math.ceil(columns[0].length / 4));
        }
        // Keep to the planned number of sub-columns so the diagram keeps the
        // chosen shape; a group may only open another if it fits nowhere else
        const subColumnLimit = Math.max(1, estimate(maxRows).linkedSubColumns);

        // Groups taller than a sub-column are split into pieces, one box each
        const linkedGroups = [];
        rawGroups.forEach(group => {
            for (let i = 0; i < group.names.length; i += maxRows) {
                linkedGroups.push({names: group.names.slice(i, i + maxRows), children: group.children});
            }
        });

        /**
         * Compute the full drawing for a given row order of the left levels
         * (order[i] lists the hosts of level i, for i >= 1): host positions,
         * boxes and edges. Levels keep their columns; only rows change.
         * spread is the cost of putting a rightmost group one sub-column
         * further out, against moving it one row from its children's height.
         * pinned optionally fixes some rightmost groups at {k, start}.
         * sp is the spacing ({rowHeight, columnGap, subColumnGap}).
         */
        const place = (rawOrder, spread = 1.5, pinned = null, sp = BASE) => {
            const order = rawOrder.map((names, col) => col ? cluster(names) : names);
            const rowY = row => PADDING + row * sp.rowHeight;
            const coords = new Map();
            let x = PADDING;

            // Left levels: deepest first, each starting centred against maxRows
            for (let col = layerCount - 1; col >= 1; col--) {
                x += columnWidth(col, order[col]) + LABEL_OFFSET;
                const offset = (maxRows - order[col].length) / 2;
                order[col].forEach((name, i) => coords.set(name, {x, y: rowY(offset + i)}));
                x += sp.columnGap;
            }

            // Keep arrows horizontal: move each left host towards the (median)
            // height of the hosts it connects to (anchorOf gives where a
            // neighbour's arrows start or end), keeping the row order and at
            // least one row between hosts. Alternate directions a few times so
            // alignment can travel along chains.
            const alignLeft = (hostAnchor, rounds) => {
                const lo = rowY(0), hi = rowY(maxRows - 1);
                // A sibling group's arrows meet at the middle of its box
                const middleOf = (group, at) => d3.mean(group.names, at);
                const anchorOf = name => siblingOf.has(name) ? middleOf(siblingOf.get(name), hostAnchor) : hostAnchor(name);
                const target = name => {
                    const ys = parentsOf.get(name).concat(childrenOf.get(name))
                        .map(anchorOf).filter(y => y !== undefined);
                    // Line the host up exactly with one neighbour: the median, or
                    // with an even count whichever middle value is nearer to where
                    // the host is now (an average would slope all of its arrows).
                    // Siblings all aim for the same height, so they stay together.
                    const own = siblingOf.has(name) ? middleOf(siblingOf.get(name), n => coords.get(n).y) : coords.get(name).y;
                    if (!ys.length) return own;
                    ys.sort((a, b) => a - b);
                    const mid = ys.length >> 1;
                    if (ys.length % 2) return ys[mid];
                    return Math.abs(ys[mid - 1] - own) <= Math.abs(ys[mid] - own) ? ys[mid - 1] : ys[mid];
                };
                const alignOne = col => {
                    // Half a row extra around each sibling box keeps it clear of its neighbours
                    const offsets = [];
                    order[col].forEach((name, i) => {
                        let offset = i ? offsets[i - 1] + sp.rowHeight : 0;
                        const before = i ? siblingOf.get(order[col][i - 1]) : undefined, here = siblingOf.get(name);
                        if (i && before !== here && (before || here)) offset += sp.rowHeight / 2;
                        offsets.push(offset);
                    });
                    const ys = alignColumn(order[col].map(target), offsets, lo, hi);
                    order[col].forEach((name, i) => coords.get(name).y = ys[i]);
                };
                for (let round = 0; round < rounds; round++) {
                    for (let col = 1; col < layerCount; col++) alignOne(col);
                    for (let col = layerCount - 1; col >= 1; col--) alignOne(col);
                }
            };
            // First among the left levels only (rightmost groups aren't placed yet)
            alignLeft(name => rightmost.has(name) ? undefined : coords.get(name).y, 3);

            // Rightmost level: put each group at the height of its children,
            // in whichever sub-column lets it sit closest to that height
            linkedGroups.forEach(group => {
                const meanY = d3.mean(group.children, child => coords.get(child).y);
                group.desired = (meanY - PADDING) / sp.rowHeight - (group.names.length - 1) / 2;
            });
            // A sub-column tracks which rows are taken; a group needs its own
            // rows plus a free row above and below to keep boxes apart.
            const subColumns = [];
            const newSub = () => ({taken: new Array(maxRows).fill(false), groups: []});
            const fits = (column, start, size) => {
                if (start < 0 || start + size > maxRows) return false;
                for (let r = Math.max(0, start - 1); r <= Math.min(maxRows - 1, start + size); r++) {
                    if (column.taken[r]) return false;
                }
                return true;
            };
            const put = (k, group, start) => {
                while (subColumns.length <= k) subColumns.push(newSub());
                const column = subColumns[k];
                for (let r = start; r < start + group.names.length; r++) column.taken[r] = true;
                column.groups.push({group, start});
            };

            // Groups with a position chosen by the final refinement go first
            const pending = [];
            linkedGroups.forEach(group => {
                const fixed = pinned && pinned.get(group);
                if (fixed && fits(subColumns[fixed.k] || newSub(), fixed.start, group.names.length)) {
                    put(fixed.k, group, fixed.start);
                } else {
                    pending.push(group);
                }
            });
            pending
                .sort((a, b) => a.desired - b.desired)
                .forEach(group => {
                    const size = group.names.length;
                    const search = limit => {
                        let best = null;
                        for (let k = 0; k <= Math.min(subColumns.length, limit - 1); k++) {
                            const column = subColumns[k] || newSub();
                            for (let start = 0; start + size <= maxRows; start++) {
                                if (!fits(column, start, size)) continue;
                                // Further sub-columns mean longer edges across more boxes
                                const cost = Math.abs(start - group.desired) + k * spread;
                                if (!best || cost < best.cost) best = {k, start, cost};
                            }
                        }
                        return best;
                    };
                    const best = search(subColumnLimit) || search(Infinity);
                    put(best.k, group, best.start);
                });
            // Drop sub-columns left empty by pinned positions
            for (let k = subColumns.length - 1; k >= 0; k--) {
                if (!subColumns[k].groups.length) subColumns.splice(k, 1);
            }
            linkedGroups.forEach(group => group.placed = null);
            subColumns.forEach((column, k) => column.groups.forEach(g => g.group.placed = {k, start: g.start}));

            // Then line the left levels up with the boxes that now point at them
            // (a box's arrows leave from its middle)
            // (a box's arrows leave from its middle). Boxes sit on the row grid;
            // first let each one slide up to 0.4 of a row towards the median
            // height of its children, so a single arrow can come out level. The
            // blank row between boxes keeps them apart.
            const boxMiddle = new Map();
            subColumns.forEach(column => column.groups.forEach(placedGroup => {
                const {group, start} = placedGroup;
                const middle = rowY(start + (group.names.length - 1) / 2);
                const want = d3.median(group.children, child => coords.get(child).y);
                const limit = 0.4 * sp.rowHeight;
                placedGroup.offset = Math.max(-limit, Math.min(limit, want - middle));
                group.names.forEach(name => boxMiddle.set(name, middle + placedGroup.offset));
            }));
            alignLeft(name => rightmost.has(name) ? boxMiddle.get(name) : coords.get(name).y, 2);

            // Hosts with no children go last, in sub-columns of their own
            looseChunks(maxRows).forEach(names => subColumns.push({
                groups: [{group: {names, children: []}, start: Math.floor((maxRows - names.length) / 2)}]
            }));

            const boxes = [];
            subColumns.forEach((column, k) => {
                if (k > 0) x += sp.subColumnGap;
                x += widest([].concat(...column.groups.map(g => g.group.names))) + LABEL_OFFSET;
                column.groups.forEach(({group, start, offset = 0}) => {
                    group.names.forEach((name, i) => coords.set(name, {x, y: rowY(start + i) + offset}));
                    boxes.push({
                        names: group.names,
                        children: group.children,
                        x0: x - LABEL_OFFSET - widest(group.names) - BOX_PAD_X,
                        x1: x + 5 + BOX_PAD_X,
                        y0: rowY(start) + offset - BASE.rowHeight / 2 + 2,
                        y1: rowY(start + group.names.length - 1) + offset + BASE.rowHeight / 2 - 2
                    });
                });
            });

            // Sibling groups further left
            const seenSiblings = new Set();
            siblingOf.forEach(group => {
                if (seenSiblings.has(group)) return;
                seenSiblings.add(group);
                const ys = group.names.map(name => coords.get(name).y);
                const x = coords.get(group.names[0]).x;
                boxes.push({
                    names: group.names,
                    children: group.children,
                    sibling: true,
                    x0: x - LABEL_OFFSET - widest(group.names) - BOX_PAD_X,
                    x1: x + 5 + BOX_PAD_X,
                    y0: Math.min(...ys) - sp.rowHeight / 2 + 2,
                    y1: Math.max(...ys) + sp.rowHeight / 2 - 2
                });
            });

            // Edges leave from the far (left) end of the parent's label, or from
            // the box it is in, and run left into the child's dot, or into the
            // box it is in. One edge per box, whichever of its hosts it is for.
            const boxOf = new Map();
            boxes.forEach(box => box.names.forEach(name => boxOf.set(name, box)));
            const edgeMap = new Map();
            validLinks.forEach(l => {
                const from = boxOf.get(l.source) || l.source, to = siblingOf.has(l.target) ? boxOf.get(l.target) : l.target;
                if (!edgeMap.has(from)) edgeMap.set(from, new Map());
                if (edgeMap.get(from).has(to)) {
                    mergeRedundancy(edgeMap.get(from).get(to), l);
                    return;
                }
                const p = coords.get(l.source);
                const children = typeof to === "string" ? [to] : to.names;
                edgeMap.get(from).set(to, {
                    source: typeof from === "string"
                        ? {x: p.x - LABEL_OFFSET - labelWidth.get(l.source) - 5, y: p.y}
                        : {x: from.x0, y: (from.y0 + from.y1) / 2},
                    target: typeof to === "string" ? coords.get(to) : {x: to.x1, y: (to.y0 + to.y1) / 2},
                    child: children[0],
                    children,
                    parents: typeof from === "string" ? [from] : from.names
                });
                mergeRedundancy(edgeMap.get(from).get(to), l);
            });
            const edges = [];
            edgeMap.forEach(targets => targets.forEach(edge => edges.push(edge)));

            // Where each host's edges start, for ordering its children
            const anchorY = new Map();
            coords.forEach((p, name) => anchorY.set(name, p.y));
            boxes.forEach(box => box.names.forEach(name => anchorY.set(name, (box.y0 + box.y1) / 2)));

            return {
                coords, boxes, edges, anchorY,
                subColumnCount: subColumns.length,
                width: x + 5 + BOX_PAD_X + PADDING
            };
        };

        // Count crossing edges, treating each as a straight line (the drawn
        // curves cross in the same places). Edges sharing an end can't cross.
        const crossings = edges => {
            let count = 0;
            const same = (a, b) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;
            const yAt = (e, x) => e.source.y + (e.target.y - e.source.y) * (x - e.source.x) / (e.target.x - e.source.x);
            for (let i = 0; i < edges.length; i++) {
                for (let j = i + 1; j < edges.length; j++) {
                    const a = edges[i], b = edges[j];
                    if (same(a.source, b.source) || same(a.target, b.target)) continue;
                    const lo = Math.max(a.target.x, b.target.x);
                    const hi = Math.min(a.source.x, b.source.x);
                    if (hi - lo < 1) continue;
                    if ((yAt(a, lo) - yAt(b, lo)) * (yAt(a, hi) - yAt(b, hi)) < 0) count++;
                }
            }
            return count;
        };
        // Count edges that run through a box or a host label they don't belong
        // to; that hides text just as badly as a crossing does.
        const obstacleHits = geo => {
            const obstacles = geo.boxes.map(b => ({x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1}));
            geo.coords.forEach((p, name) => {
                if (rightmost.has(name) || siblingOf.has(name)) return; // already inside a box
                obstacles.push({
                    x0: p.x - LABEL_OFFSET - labelWidth.get(name), x1: p.x + 5,
                    y0: p.y - BASE.rowHeight / 2 + 5, y1: p.y + BASE.rowHeight / 2 - 5
                });
            });
            let count = 0;
            geo.edges.forEach(e => {
                obstacles.forEach(o => {
                    const lo = Math.max(o.x0, e.target.x + 6), hi = Math.min(o.x1, e.source.x - 1);
                    if (hi <= lo) return;
                    const yA = e.source.y + (e.target.y - e.source.y) * (lo - e.source.x) / (e.target.x - e.source.x);
                    const yB = e.source.y + (e.target.y - e.source.y) * (hi - e.source.x) / (e.target.x - e.source.x);
                    if (Math.max(yA, yB) > o.y0 && Math.min(yA, yB) < o.y1) count++;
                });
            });
            return count;
        };
        // Fewest crossings and hidden labels first; among equals, prefer
        // shorter vertical runs
        const score = geo => (crossings(geo.edges) + obstacleHits(geo)) * 1e6
            + d3.sum(geo.edges, e => Math.abs(e.source.y - e.target.y));

        // Reorder the rows of the left levels to minimise crossings. Hosts never
        // change level, so the left-to-right placement stays as it is.
        const order = columns.map(c => c.slice());
        let bestOrder = order.map(c => c.slice());
        let bestGeo = place(order);
        let bestScore = score(bestGeo);
        let bestSpread = 1.5;
        let bestPinned = null;
        const consider = () => {
            const geo = place(order);
            const s = score(geo);
            if (s < bestScore) {
                bestScore = s;
                bestGeo = geo;
                bestOrder = order.map(c => c.slice());
                return true;
            }
            return false;
        };

        if (layerCount > 1) {
            const sortBy = (col, neighbours) => {
                const geo = place(order);
                const key = new Map(order[col].map(name => {
                    const list = neighbours.get(name);
                    const own = geo.coords.get(name).y;
                    return [name, list.length ? d3.mean(list, n => geo.anchorY.get(n)) : own];
                }));
                order[col].sort((a, b) => key.get(a) - key.get(b));
            };

            // Barycenter sweeps, alternating towards the parents and the children
            for (let round = 0; round < 8; round++) {
                for (let col = 1; col < layerCount; col++) sortBy(col, parentsOf);
                consider();
                for (let col = layerCount - 1; col >= 1; col--) sortBy(col, childrenOf);
                consider();
            }

            // Then try swapping neighbours in each level while that still helps
            // (skipped on very large graphs to keep rendering quick)
            order.forEach((c, i) => order[i] = bestOrder[i].slice());
            if (validLinks.length <= 400) {
                for (let pass = 0, improved = true; improved && pass < 6; pass++) {
                    improved = false;
                    for (let col = 1; col < layerCount; col++) {
                        for (let i = 0; i + 1 < order[col].length; i++) {
                            [order[col][i], order[col][i + 1]] = [order[col][i + 1], order[col][i]];
                            if (consider()) {
                                improved = true;
                            } else {
                                [order[col][i], order[col][i + 1]] = [order[col][i + 1], order[col][i]];
                            }
                        }
                    }
                }
            }
        }

        // Try a few trade-offs for spreading the rightmost groups out
        [0.25, 0.75, 3, 6, 12].forEach(spread => {
            const geo = place(bestOrder, spread);
            const s = score(geo);
            if (s < bestScore) {
                bestScore = s;
                bestGeo = geo;
                bestSpread = spread;
            }
        });

        // Then try moving each rightmost group to any free spot within a few
        // rows of where it is, in any sub-column, keeping each move that lowers
        // the score (skipped on very large graphs)
        if (linkedGroups.length > 1 && validLinks.length <= 400) {
            place(bestOrder, bestSpread);
            const pinned = new Map(linkedGroups.map(group => [group, group.placed]));
            for (let pass = 0, improved = true; improved && pass < 3; pass++) {
                improved = false;
                linkedGroups.forEach(group => {
                    const current = pinned.get(group);
                    const subCount = Math.max(...[...pinned.values()].map(p => p.k)) + 1;
                    let bestMove = null;
                    for (let k = 0; k < Math.max(subCount, subColumnLimit); k++) {
                        for (let start = current.start - 3; start <= current.start + 3; start++) {
                            if (k === current.k && start === current.start) continue;
                            if (start < 0 || start + group.names.length > maxRows) continue;
                            const trial = new Map(pinned).set(group, {k, start});
                            const geo = place(bestOrder, bestSpread, trial);
                            const s = score(geo);
                            if (s < bestScore && (!bestMove || s < bestMove.s)) bestMove = {trial, geo, s};
                        }
                    }
                    if (bestMove) {
                        bestScore = bestMove.s;
                        bestGeo = bestMove.geo;
                        bestPinned = bestMove.trial;
                        improved = true;
                        // A move can push other groups around; record where all of them ended up
                        place(bestOrder, bestSpread, bestMove.trial);
                        linkedGroups.forEach(g => pinned.set(g, g.placed));
                    }
                });
            }
        }

        // Size of a layout, cropped to the rows actually used
        const extent = geo => {
            const ys = [...geo.coords.values()].map(p => p.y);
            const minY = Math.min(...ys), maxY = Math.max(...ys);
            return {top: minY - PADDING, height: maxY - minY + 2 * PADDING + 8, rows: maxY - minY};
        };

        // Spread out a little where there is room, so arrows between levels
        // and rows aren't cramped, but keep it compact: the lists of boxes in
        // the rightmost level stay at their normal distance, rows stretch to at
        // most 1.25x and the gaps between levels to at most 1.75x. On a large
        // screen the rest is left as margin around the (centred) diagram
        // rather than pulling the lists apart.
        // (not for lanes, options.fixed: their columns must stay aligned)
        let geo = bestGeo;
        if (avail && avail.width > 0 && avail.height > 0 && !options.fixed) {
            const sp = Object.assign({}, BASE);
            const levelGaps = (layerCount - 1) * BASE.columnGap;
            const extraWidth = avail.width - geo.width;
            if (extraWidth > 0 && levelGaps > 0) {
                sp.columnGap = BASE.columnGap * Math.min(1.75, 1 + extraWidth / levelGaps);
            }
            const size = extent(geo);
            const rowSteps = size.rows / BASE.rowHeight;
            const extraHeight = avail.height - size.height;
            if (extraHeight > 0 && rowSteps >= 1) {
                sp.rowHeight = Math.min(1.25 * BASE.rowHeight, BASE.rowHeight + extraHeight / rowSteps);
            }
            geo = place(bestOrder, bestSpread, bestPinned, sp);
        }

        const size = extent(geo);
        return {coords: geo.coords, boxes: geo.boxes, edges: geo.edges, width: geo.width, height: size.height, top: size.top};
    }

    /** A glob (* any characters, ? one) as a regular expression */
    function globRegex(pattern) {
        return new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
    }

    // Tints for segments with these names (drawn at 8% opacity, so pastel on
    // a light page and faint on a dark one)
    const SEGMENT_TINTS = {red: "#e5484d", amber: "#f5a524", green: "#30a46c", blue: "#3e63dd"};
    const TINT_OPACITY = 0.08;
    const TINT_PAD = 12; // tint beyond a segment's outermost hosts
    let bandClipCount = 0; // clip paths need ids unique on the page

    // A colour seen through another at this opacity, as "rgb(r, g, b)" (the
    // first may be "rgb(...)"/"rgba(...)" or "#rrggbb")
    function blend(under, over, opacity) {
        const rgb = colour => colour.startsWith("#")
            ? [1, 3, 5].map(i => parseInt(colour.slice(i, i + 2), 16))
            : (colour.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
        const a = rgb(under), b = rgb(over);
        return "rgb(" + a.map((v, i) => Math.round(v + (b[i] - v) * opacity)).join(", ") + ")";
    }

    // Lanes: a band per lane across the whole width, with room for its label
    const LANE_HEAD = 16, LANE_GAP = 14;

    /**
     * The standard layout, with lanes and segments.
     *
     * options.laneOf(node): the host's lane, {key, label, order}; with two or
     * more lanes, each is laid out on its own (computeLayout) in a horizontal
     * band, with the same columns everywhere, and the bands are stacked.
     * options.rankOf(node) and options.segments: segments from left to right
     * (see assignLevels); when they can be kept apart, a vertical divider is
     * drawn between them.
     *
     * Returns computeLayout's result plus lanes: [{label, y0, y1}] and
     * dividers: [{x, left, right}].
     */
    function computeStandardLayout(nodes, links, avail, options = {}) {
        const names = new Set(nodes.map(n => n.name));
        const validLinks = links.filter(l => names.has(l.source) && names.has(l.target) && l.source !== l.target);
        // (options.shared: levels and column widths worked out for a larger
        // graph, e.g. all environments, so they all have the same columns)
        const levels = options.shared ? options.shared.levels : assignLevels(nodes, validLinks, options.rankOf);

        const laneByKey = new Map();
        if (options.laneOf) {
            nodes.forEach(n => {
                const lane = options.laneOf(n);
                if (!laneByKey.has(lane.key)) laneByKey.set(lane.key, Object.assign({nodes: []}, lane));
                laneByKey.get(lane.key).nodes.push(n);
            });
        }
        const lanes = [...laneByKey.values()].sort((a, b) => d3.ascending(a.order, b.order) || d3.ascending(a.key, b.key));

        let geo;
        if (lanes.length < 2) {
            geo = computeLayout(nodes, validLinks, avail, options.shared
                ? Object.assign({}, levels, {columnWidths: options.shared.columnWidths, fixed: true, allLinks: options.shared.links})
                : levels);
            geo.lanes = [];
        } else {
            geo = stackLanes(nodes, validLinks, avail, levels, lanes, options.shared);
        }

        // Dividers between neighbouring segments that are kept apart, or why not
        geo.dividers = [];
        geo.segmentConflicts = (levels.conflicts || []).map(c => Object.assign({}, c, {
            childSegment: options.segments[options.rankOf(nodes.find(n => n.name === c.child))],
            parentSegment: options.segments[options.rankOf(nodes.find(n => n.name === c.parent))]
        }));
        const guides = segmentGuides(nodes, geo.coords, geo.boxes, measureLabels(nodes), options, levels.separated);
        geo.dividers = guides.dividers;
        geo.dividerProblems = guides.problems;
        geo.segmentExtents = guides.extents;
        // Room above the hosts for the segments' names (lanes have it already;
        // in an environment, also when only the other environments have them)
        const dividersDrawn = geo.dividers.length || (options.shared && options.shared.levels.separated);
        if (dividersDrawn && !geo.lanes.length) {
            geo.top -= 14;
            geo.height += 14;
        }
        return geo;
    }

    /**
     * Arrows between parts of a drawing laid out on their own (lanes,
     * environments), like those within: from a parent's label or its box, to a
     * child's dot or its sibling box, one per pair of boxes. partOf maps each
     * host to its part; only links between different parts are drawn.
     */
    function crossEdges(links, coords, boxes, labelWidth, partOf) {
        const boxOf = new Map();
        boxes.forEach(box => box.names.forEach(name => boxOf.set(name, box)));
        const between = new Map();
        links.filter(l => partOf.get(l.source) !== partOf.get(l.target)).forEach(l => {
            if (!coords.has(l.source) || !coords.has(l.target)) return;
            const from = boxOf.get(l.source) || l.source;
            const to = boxOf.has(l.target) && boxOf.get(l.target).sibling ? boxOf.get(l.target) : l.target;
            if (!between.has(from)) between.set(from, new Map());
            if (between.get(from).has(to)) {
                mergeRedundancy(between.get(from).get(to), l);
                return;
            }
            const p = coords.get(l.source), c = coords.get(l.target);
            const children = typeof to === "string" ? [to] : to.names;
            const edge = {
                source: typeof from === "string"
                    ? {x: p.x - LABEL_OFFSET - labelWidth.get(l.source) - 5, y: p.y}
                    : {x: from.x0, y: (from.y0 + from.y1) / 2},
                target: typeof to === "string" ? {x: c.x, y: c.y} : {x: to.x1, y: (to.y0 + to.y1) / 2},
                child: children[0],
                children,
                parents: typeof from === "string" ? [from] : from.names
            };
            mergeRedundancy(edge, l);
            between.get(from).set(to, edge);
        });
        const edges = [];
        between.forEach(targets => targets.forEach(edge => edges.push(edge)));
        return edges;
    }

    // Environments: one band each, top to bottom, with room for its name
    const ENV_HEAD = 20, ENV_GAP = 18;

    /**
     * The graph split by environment (options.envOf(node): {key, label,
     * order}): each environment is laid out on its own, as the whole graph
     * would be (computeStandardLayout: its own columns, lanes and segments),
     * and the environments are stacked top to bottom. Dependencies between
     * environments are drawn as arrows between them.
     *
     * Returns computeStandardLayout's shape, plus environments: [{label, y0,
     * y1, top, lanes, dividers, segmentExtents}] (top: where its drawing
     * starts, below its name).
     */
    function computeEnvironments(nodes, links, avail, options) {
        const byKey = new Map();
        nodes.forEach(n => {
            const env = options.envOf(n);
            if (!byKey.has(env.key)) byKey.set(env.key, Object.assign({nodes: []}, env));
            byKey.get(env.key).nodes.push(n);
        });
        const envs = [...byKey.values()].sort((a, b) => d3.ascending(a.order, b.order) || d3.ascending(a.key, b.key));
        if (envs.length < 2) return computeStandardLayout(nodes, links, avail, options);

        const labelWidth = measureLabels(nodes);
        // The same columns in every environment: levels (with segments) and
        // column widths of the whole graph, so arrows between environments
        // still point right
        const names = new Set(nodes.map(n => n.name));
        const valid = links.filter(l => names.has(l.source) && names.has(l.target) && l.source !== l.target);
        const levels = assignLevels(nodes, valid, options.rankOf);
        const shared = {levels, columnWidths: columnWidthsOf(nodes, levels, labelWidth), links: valid};
        const envOptions = Object.assign({}, options, {shared});
        const envOfName = new Map();
        const coords = new Map(), boxes = [], edges = [], areas = [];
        let problems;
        let offset = 0, width = 0;
        envs.forEach(env => {
            const inEnv = new Set(env.nodes.map(n => n.name));
            env.nodes.forEach(n => envOfName.set(n.name, env.key));
            const area = avail && avail.width > 0 && avail.height > 0
                ? {width: avail.width, height: avail.height * env.nodes.length / nodes.length} : null;
            const g = computeStandardLayout(env.nodes, valid.filter(l => inEnv.has(l.source) && inEnv.has(l.target)), area, envOptions);
            const dy = offset + ENV_HEAD - g.top;
            const shift = p => ({x: p.x, y: p.y + dy});
            g.coords.forEach((p, name) => coords.set(name, shift(p)));
            g.boxes.forEach(box => boxes.push(Object.assign({}, box, {y0: box.y0 + dy, y1: box.y1 + dy})));
            g.edges.forEach(e => edges.push(Object.assign({}, e, {source: shift(e.source), target: shift(e.target)})));
            areas.push({
                label: env.label,
                y0: offset,
                top: offset + ENV_HEAD,
                y1: offset + ENV_HEAD + g.height,
                lanes: (g.lanes || []).map(b => Object.assign({}, b, {y0: b.y0 + dy, y1: b.y1 + dy})),
                dividers: g.dividers || [],
                segmentExtents: g.segmentExtents || {}
            });
            width = Math.max(width, g.width);
            offset += ENV_HEAD + g.height + ENV_GAP;
        });
        crossEdges(links, coords, boxes, labelWidth, envOfName).forEach(edge => edges.push(edge));

        // The segments line up across environments: dividers from all hosts,
        // the same in every environment, and the tints fill each band from its
        // left end to its right end
        const guides = segmentGuides(nodes, coords, boxes, labelWidth, options, levels.separated);
        const segmentNames = Object.keys(guides.extents);
        if (segmentNames.length) {
            guides.extents[segmentNames[0]].x0 = 4;
            guides.extents[segmentNames[segmentNames.length - 1]].x1 = width - 4;
        }
        areas.forEach(area => {
            area.dividers = guides.dividers;
            area.segmentExtents = guides.extents;
        });
        problems = guides.problems;

        return {
            coords, boxes, edges, width, height: offset - ENV_GAP, top: 0,
            lanes: [], dividers: [], segmentExtents: {}, environments: areas,
            // (conflicts once, for the whole graph)
            segmentConflicts: (levels.conflicts || []).map(c => Object.assign({}, c, {
                childSegment: options.segments[options.rankOf(nodes.find(n => n.name === c.child))],
                parentSegment: options.segments[options.rankOf(nodes.find(n => n.name === c.parent))]
            })),
            dividerProblems: problems
        };
    }

    /**
     * Where the segments are: a divider between each two neighbouring segments
     * kept apart (separated), or why not (problems), and how far each
     * segment's hosts reach (extents, for its tint).
     */
    function segmentGuides(nodes, coords, boxes, labelWidth, options, separated) {
        const result = {dividers: [], problems: [], extents: {}};
        const used = options.rankOf
            ? [...new Set(nodes.map(n => options.rankOf(n)).filter(r => r >= 0))].sort((a, b) => a - b) : [];
        if (!used.length || !(separated || used.length === 1)) return result;
        const boxOf = new Map();
        boxes.forEach(box => box.names.forEach(name => boxOf.set(name, box)));
        const left = name => boxOf.has(name) ? boxOf.get(name).x0 : coords.get(name).x - LABEL_OFFSET - labelWidth.get(name);
        const right = name => boxOf.has(name) ? boxOf.get(name).x1 : coords.get(name).x + 9;
        const namesIn = r => nodes.filter(n => options.rankOf(n) === r && coords.has(n.name)).map(n => n.name);
        used.slice(1).forEach((r, i) => {
            const before = namesIn(used[i]), after = namesIn(r);
            const furthest = before.reduce((a, b) => right(b) > right(a) ? b : a);
            const nearest = after.reduce((a, b) => left(b) < left(a) ? b : a);
            const a = right(furthest), b = left(nearest);
            if (a < b) {
                result.dividers.push({x: (a + b) / 2, left: options.segments[used[i]], right: options.segments[r]});
            } else {
                // Kept apart by level, but a host of one still reaches past a
                // host of the next (e.g. a long name), so no straight divider
                // fits between them: say which
                result.problems.push({
                    left: options.segments[used[i]], right: options.segments[r], leftHost: furthest, rightHost: nearest
                });
            }
        });
        // How far each segment's hosts reach, so its tint stops there
        used.forEach(r => {
            const names = namesIn(r);
            result.extents[options.segments[r]] = {
                x0: Math.min(...names.map(left)) - TINT_PAD,
                x1: Math.max(...names.map(right)) + TINT_PAD
            };
        });
        return result;
    }

    /** The width of each left level (column 1 and up): its widest name */
    function columnWidthsOf(nodes, levels, labelWidth) {
        const widths = [];
        nodes.forEach(n => {
            const col = levels.highest - levels.level.get(n.name);
            if (col >= 1) widths[col] = Math.max(widths[col] || 0, labelWidth.get(n.name));
        });
        return widths;
    }

    /** Lay out each lane on its own with the same columns, and stack them */
    function stackLanes(nodes, links, avail, levels, lanes, shared = null) {
        const labelWidth = measureLabels(nodes);
        // Every left level as wide as its widest name in any lane (or in the
        // larger graph this is part of)
        const columnWidths = shared ? shared.columnWidths : columnWidthsOf(nodes, levels, labelWidth);
        const allLinks = shared ? shared.links : links;
        const coords = new Map(), boxes = [], edges = [], bands = [];
        const laneOf = new Map();
        let offset = 0, width = 0;
        lanes.forEach(lane => {
            const inLane = new Set(lane.nodes.map(n => n.name));
            lane.nodes.forEach(n => laneOf.set(n.name, lane.key));
            const area = avail && avail.width > 0 && avail.height > 0
                ? {width: avail.width, height: avail.height * lane.nodes.length / nodes.length} : null;
            const g = computeLayout(lane.nodes, links.filter(l => inLane.has(l.source) && inLane.has(l.target)), area,
                {level: levels.level, highest: levels.highest, columnWidths, fixed: true, allLinks});
            const dy = offset + LANE_HEAD - g.top;
            const shift = p => ({x: p.x, y: p.y + dy});
            g.coords.forEach((p, name) => coords.set(name, shift(p)));
            g.boxes.forEach(box => boxes.push(Object.assign({}, box, {y0: box.y0 + dy, y1: box.y1 + dy})));
            g.edges.forEach(e => edges.push(Object.assign({}, e, {source: shift(e.source), target: shift(e.target)})));
            bands.push({label: lane.label, y0: offset, y1: offset + LANE_HEAD + g.height});
            width = Math.max(width, g.width);
            offset += LANE_HEAD + g.height + LANE_GAP;
        });

        crossEdges(links, coords, boxes, labelWidth, laneOf).forEach(edge => edges.push(edge));

        return {coords, boxes, edges, width, height: offset - LANE_GAP, top: 0, lanes: bands};
    }

    // Label widths as drawn (bold for group members, italic for the rest),
    // with the badge of a synthetic host
    function measureLabels(nodes) {
        const ctx = document.createElement("canvas").getContext("2d");
        return new Map(nodes.map(n => {
            ctx.font = ((n.inGroup !== undefined ? n.inGroup : n.synthetic) ? "bold" : "italic") + " " + FONT_SIZE + "px sans-serif";
            let text = ctx.measureText(n.label).width;
            // The kind in front of the name ("endpoint / "), when shown
            if (n.kindLabel) {
                ctx.font = FONT_SIZE + "px sans-serif";
                text += ctx.measureText(n.kindLabel).width;
            }
            text += extraSources(n) * SOURCE_STEP;
            return [n.name, n.aggregate ? text + BADGE_GAP + badgeWidth(ctx, n.aggregate) : text];
        }));
    }

    /**
     * Hosts without children, for the subset picker, sorted by label.
     */
    function hostsWithoutChildren(data) {
        const nodes = data.nodes || [];
        const names = new Set(nodes.map(n => n.name));
        const hasChildren = new Set((data.links || [])
            .filter(l => names.has(l.source) && names.has(l.target))
            .map(l => l.source));
        return nodes
            .filter(n => !hasChildren.has(n.name))
            .sort((a, b) => d3.ascending(a.label, b.label));
    }

    /**
     * Shorter names: drop domain suffixes that several names share, e.g.
     * "fca-nightly.alfadmz1.test.swsnet.ch" -> "fca-nightly.alfadmz1".
     * A suffix has at least two parts ("test.swsnet.ch", not "ch") and is
     * shared by at least two names; the most widely shared go first (of those
     * shared as widely, the longest), so the domain is dropped rather than a
     * part that tells hosts apart. A suffix is only
     * dropped if all shortened names stay different from each other, and at
     * least one part of each name stays.
     *
     * Returns a Map from each name to its short form (unchanged if nothing applies).
     */
    function shortNames(names) {
        const unique = [...new Set(names)];
        const count = new Map();
        unique.forEach(name => {
            const parts = name.split(".");
            for (let i = 1; i <= parts.length - 2; i++) {
                const suffix = parts.slice(i).join(".");
                count.set(suffix, (count.get(suffix) || 0) + 1);
            }
        });
        const candidates = [...count].filter(([, n]) => n >= 2)
            // (the most widely shared first; of those shared as widely, the
            // longest, e.g. "test.swsnet.ch" rather than "swsnet.ch")
            .sort((a, b) => b[1] - a[1] || b[0].split(".").length - a[0].split(".").length || d3.ascending(a[0], b[0]))
            .map(([suffix]) => suffix);
        const short = new Map(unique.map(name => [name, name]));
        candidates.forEach(suffix => {
            const affected = unique.filter(name => short.get(name) === name && name.endsWith("." + suffix));
            if (affected.length < 2) return;
            const trial = new Map(short);
            affected.forEach(name => trial.set(name, name.slice(0, -suffix.length - 1)));
            if (new Set(trial.values()).size === unique.length) {
                affected.forEach(name => short.set(name, trial.get(name)));
            }
        });
        return short;
    }

    /**
     * Host objects with the same real host (vars.real_host, e.g. "acme",
     * "acme-stag" and "acme-cloud", the same machine checked from several
     * zones) drawn as one: the object named like the real host (else the
     * first by name) keeps its row, the others become extra dots next to it
     * (node.sources, the home object first), and their dependencies move to it.
     */
    function mergeSources(data) {
        const nodes = data.nodes || [], links = data.links || [];
        const byReal = new Map();
        nodes.forEach(n => {
            const real = n.real_host || n.name;
            if (!byReal.has(real)) byReal.set(real, []);
            byReal.get(real).push(n);
        });
        const homeOf = new Map();
        const merged = [];
        byReal.forEach((group, real) => {
            if (group.length < 2) {
                merged.push(group[0]);
                return;
            }
            group.sort((a, b) => d3.ascending(a.name, b.name));
            const home = group.find(n => n.name === real) || group[0];
            const sources = [home].concat(group.filter(n => n !== home));
            sources.forEach(n => homeOf.set(n.name, home.name));
            merged.push(Object.assign({}, home, {
                sources,
                // A host group of any of its objects counts (e.g. for lanes)
                groups: [...new Set([].concat(...sources.map(n => n.groups || [])))]
            }));
        });
        if (!homeOf.size) return data;

        const to = name => homeOf.get(name) || name;
        const seen = new Map();
        links.forEach(l => {
            const source = to(l.source), target = to(l.target);
            if (source === target) return;
            const key = source + "\0" + target;
            if (!seen.has(key)) {
                seen.set(key, Object.assign({}, l, {source, target}));
            } else if ((seen.get(key).redundancy_group || null) !== (l.redundancy_group || null)) {
                // Required by one of the objects: required
                delete seen.get(key).redundancy_group;
            }
        });
        return Object.assign({}, data, {nodes: merged, links: [...seen.values()]});
    }

    /**
     * The graph with synthetic hosts' members folded into them: a member is
     * left out when its only children are synthetic hosts it is a member of,
     * and those hosts take over its parents (and so on, for members of
     * members). Members with other children stay, so no dependency is lost.
     * Returns the new data and, per synthetic host, the members left out.
     */
    function collapseMembers(data) {
        const nodes = data.nodes || [], links = data.links || [];
        const byName = new Map(nodes.map(n => [n.name, n]));
        const parentsOf = new Map(nodes.map(n => [n.name, []]));
        const childrenOf = new Map(nodes.map(n => [n.name, []]));
        links.forEach(l => {
            if (!byName.has(l.source) || !byName.has(l.target)) return;
            parentsOf.get(l.target).push(l.source);
            childrenOf.get(l.source).push(l.target);
        });
        const memberOf = (member, host) => {
            const aggregate = (byName.get(host) || {}).aggregate;
            return !!aggregate && aggregate.members.includes(member);
        };
        const hidden = new Set(nodes
            .filter(n => childrenOf.get(n.name).length && childrenOf.get(n.name).every(c => memberOf(n.name, c)))
            .map(n => n.name));
        if (!hidden.size) return {data, folded: new Map()};

        // The visible hosts a host's parents stand for
        const visibleParents = (name, seen = new Set()) => {
            const result = [];
            parentsOf.get(name).forEach(parent => {
                if (seen.has(parent)) return;
                seen.add(parent);
                if (hidden.has(parent)) result.push(...visibleParents(parent, seen));
                else result.push(parent);
            });
            return result;
        };
        const folded = new Map();
        const newLinks = [];
        nodes.filter(n => !hidden.has(n.name)).forEach(n => {
            const members = parentsOf.get(n.name).filter(p => hidden.has(p));
            if (members.length) folded.set(n.name, members);
            [...new Set(visibleParents(n.name))]
                .filter(parent => parent !== n.name)
                .forEach(parent => {
                    // A direct link keeps its redundancy group
                    const direct = links.find(l => l.source === parent && l.target === n.name);
                    newLinks.push(direct && direct.redundancy_group
                        ? {source: parent, target: n.name, redundancy_group: direct.redundancy_group}
                        : {source: parent, target: n.name});
                });
        });
        return {
            data: Object.assign({}, data, {nodes: nodes.filter(n => !hidden.has(n.name)), links: newLinks}),
            folded
        };
    }

    /**
     * The part of the graph above some hosts: those hosts, their parents,
     * their parents' parents and so on, with the dependencies between them.
     */
    function subsetAbove(data, names) {
        const parentsOf = new Map();
        (data.links || []).forEach(l => {
            if (!parentsOf.has(l.target)) parentsOf.set(l.target, []);
            parentsOf.get(l.target).push(l.source);
        });
        const keep = new Set(names);
        const queue = [...names];
        while (queue.length) {
            (parentsOf.get(queue.shift()) || []).forEach(parent => {
                if (!keep.has(parent)) {
                    keep.add(parent);
                    queue.push(parent);
                }
            });
        }
        return {
            nodes: (data.nodes || []).filter(n => keep.has(n.name)),
            links: (data.links || []).filter(l => keep.has(l.source) && keep.has(l.target))
        };
    }

    // What is shown lives in the page URL, so it can be bookmarked or shared:
    // --- Business process view ---------------------------------------------
    //
    // The same hosts and dependencies as the graph, as nested processes: a
    // host is a process whose parts are what it depends on (its parents),
    // combined with an operator. Plain dependencies need all their parents
    // (AND); the alternatives of a redundancy group need one (OR); a synthetic
    // host's members need its mode (AND, OR, or MIN n for a quorum). A host
    // with parts of several kinds gets a part per redundancy group and one
    // for its members. The top-level processes are the hosts nothing depends
    // on.

    // Problems first: the order of the parts and of the state counts
    const PROCESS_SEVERITY = {critical: 5, unreachable: 4, unknown: 3, warning: 2, pending: 1, ok: 0};
    const PROCESS_COLOURS = {
        ok: COLOURS.up, warning: COLOURS.warning, critical: COLOURS.critical,
        unreachable: COLOURS.unreachable, unknown: COLOURS.unknown, pending: COLOURS.pending
    };

    // The operator for a synthetic host's members
    function memberOperator(aggregate) {
        const total = aggregate.total, needed = aggregate.needed;
        const title = aggregate.mode + ": needs " + aggregateText(aggregate);
        if (aggregate.mode === "all") return {label: "AND", title, needed};
        if (aggregate.mode === "any") return {label: "OR", title, needed};
        return {label: needed === null ? "?" : "MIN " + needed, title, needed: needed === null ? total : needed};
    }

    // Counts like the aggregator: OK and WARNING are healthy, and so is a
    // problem in a downtime (planned work)
    const processHealthy = item => item.state === "ok" || item.state === "warning" || item.downtime;

    function hostProcessState(n) {
        const state = {up: "ok", down: "critical", unreachable: "unreachable", pending: "pending"}[stateName(n)] || "unknown";
        const result = {
            state,
            text: {ok: "UP", critical: "DOWN", unreachable: "UNREACHABLE", pending: "PENDING"}[state] || "UNKNOWN",
            downtime: inPlannedDowntime(n),
            handled: isHandled(n)
        };
        // A synthetic host that is up, but not all of its members are
        if (n.aggregate && state === "ok") {
            const health = aggregateHealth(n.aggregate);
            if (health === "degraded") Object.assign(result, {state: "warning", text: "UP · degraded"});
            if (health === "failed") Object.assign(result, {state: "critical", text: "UP · failed"});
        }
        return result;
    }

    const processOrder = (a, b) => d3.descending(PROCESS_SEVERITY[a.state], PROCESS_SEVERITY[b.state])
        || d3.ascending(a.label, b.label);

    /**
     * The processes of the graph data.
     *
     * Returns {roots: [item]}; an item is {id, kind: "host"|"group", name,
     * label, node (hosts), state, text, downtime, handled, operator ({label,
     * title, needed} or null), worstBelow (the worst state of anything it
     * depends on), parts()} with parts() worked out on demand
     * (hosts shared by several processes appear under each). A part that
     * would repeat a host further up (a cycle) is left out.
     */
    function processModel(nodes, links) {
        const byName = new Map(nodes.map(n => [n.name, n]));
        const parentLinks = new Map(nodes.map(n => [n.name, []]));
        const hasChildren = new Set();
        const seen = new Set();
        links.forEach(l => {
            const key = l.source + "\u0000" + l.target;
            if (!byName.has(l.source) || !byName.has(l.target) || l.source === l.target || seen.has(key)) return;
            seen.add(key);
            parentLinks.get(l.target).push(l);
            hasChildren.add(l.source);
        });

        // The worst state anywhere below a host (its parents, theirs, ...)
        const worst = (a, b) => PROCESS_SEVERITY[b] > PROCESS_SEVERITY[a] ? b : a;
        const below = new Map();
        const worstBelow = (name, stack = new Set()) => {
            if (below.has(name)) return below.get(name);
            if (stack.has(name)) return "ok"; // a cycle
            stack.add(name);
            let result = "ok";
            parentLinks.get(name).forEach(l => {
                result = worst(result, worst(hostProcessState(byName.get(l.source)).state, worstBelow(l.source, stack)));
            });
            stack.delete(name);
            below.set(name, result);
            return result;
        };

        const groupItem = (id, name, operator, members, state) => {
            const result = {id, kind: "group", name, label: name, operator, partCount: members.length, parts: () => members,
                worstBelow: members.reduce((w, m) => worst(w, worst(m.state, m.worstBelow)), "ok")};
            if (state) return Object.assign(result, state);
            const healthy = members.filter(processHealthy).length;
            const pending = members.every(m => m.state === "pending");
            const status = pending ? "pending" : healthy < operator.needed ? "critical"
                : members.some(m => m.state !== "ok") ? "warning" : "ok";
            return Object.assign(result, {
                state: status,
                text: {ok: "OK", warning: "WARNING", critical: "CRITICAL", pending: "PENDING"}[status],
                downtime: false, handled: false
            });
        };

        const hostItem = (name, above) => {
            const n = byName.get(name);
            const path = new Set(above).add(name);
            const item = Object.assign({id: name, kind: "host", name, label: n.label, node: n, operator: null,
                worstBelow: worstBelow(name)}, hostProcessState(n));
            const all = parentLinks.get(name).filter(l => !path.has(l.source));
            const isMember = l => !!(n.aggregate && n.aggregate.members.includes(l.source));
            const members = all.filter(isMember);
            const redundancy = new Map();
            const plain = [];
            all.filter(l => !isMember(l)).forEach(l => {
                if (!l.redundancy_group) return plain.push(l.source);
                if (!redundancy.has(l.redundancy_group)) redundancy.set(l.redundancy_group, []);
                redundancy.get(l.redundancy_group).push(l.source);
            });
            item.partCount = plain.length + redundancy.size + (members.length ? 1 : 0);
            if (!item.partCount) return item;
            const hosts = names => names.map(p => hostItem(p, path)).sort(processOrder);
            if (members.length && !plain.length && !redundancy.size) {
                // Only members: the host itself combines them by its mode
                item.operator = memberOperator(n.aggregate);
                item.partCount = members.length;
                item.parts = () => hosts(members.map(l => l.source));
                return item;
            }
            item.operator = {label: "AND", title: "needs all of its parents", needed: item.partCount};
            item.parts = () => {
                const parts = hosts(plain);
                redundancy.forEach((sources, group) => {
                    parts.push(groupItem("\u0000redundancy:" + group, group,
                        {label: "OR", title: "redundancy group " + group + ": needs one", needed: 1}, hosts(sources)));
                });
                if (members.length) {
                    const health = aggregateHealth(n.aggregate);
                    const status = {ok: "ok", degraded: "warning", failed: "critical"}[health];
                    parts.push(groupItem("\u0000members", "members", memberOperator(n.aggregate), hosts(members.map(l => l.source)),
                        {state: status, text: {ok: "OK", warning: "WARNING", critical: "CRITICAL"}[status], downtime: false, handled: false}));
                }
                return parts.sort(processOrder);
            };
            return item;
        };

        let tops = nodes.filter(n => !hasChildren.has(n.name));
        if (!tops.length) tops = nodes; // everything in a cycle
        return {roots: tops.map(n => hostItem(n.name, [])).sort(processOrder)};
    }

    // "2 critical · 1 warning", or "12 OK"; null without services
    function servicesShort(services) {
        if (!services || !services.total) return null;
        const parts = ["critical", "warning", "unknown"].filter(s => services[s]).map(s => services[s] + " " + s);
        return parts.length ? parts.join(" · ") : services.total + " OK";
    }

    // ?host=a&host=b for a subset, ?hostgroup=g for the host groups graphed,
    // ?services=notified to leave out services with notifications disabled,
    // ?members=collapsed, ?kind=show, ?lanes=off and ?segments=off
    const readUrlState = () => {
        const params = new URLSearchParams(window.location.search);
        return {
            hosts: params.getAll("host"),
            hostgroups: params.getAll("hostgroup"),
            notifiedOnly: params.get("services") === "notified",
            collapsed: params.get("members") === "collapsed",
            showKinds: params.get("kind") === "show",
            shortNames: params.get("names") !== "full",
            lanes: params.get("lanes") !== "off",
            segments: params.get("segments") !== "off",
            environments: params.get("envs") === "on",
            // The graph, or the same data as business processes
            view: ["tiles", "tree"].includes(params.get("view")) ? params.get("view") : "graph",
            // (layout=elk|hybrid from older bookmarks is dropped: there is one layout)
        };
    };
    // Write the state into URL parameters, always in the same order: hosts,
    // host groups, then options (other parameters are kept)
    const stateParams = (params, state) => {
        ["host", "hostgroup", "services", "members", "kind", "names", "lanes", "segments", "envs", "view", "layout"]
            .forEach(name => params.delete(name));
        (state.hosts || []).forEach(name => params.append("host", name));
        (state.hostgroups || []).forEach(name => params.append("hostgroup", name));
        if (state.notifiedOnly) params.append("services", "notified");
        if (state.collapsed) params.append("members", "collapsed");
        if (state.showKinds) params.append("kind", "show");
        if (state.shortNames === false) params.append("names", "full");
        if (state.lanes === false) params.append("lanes", "off");
        if (state.segments === false) params.append("segments", "off");
        if (state.environments) params.append("envs", "on");
        if (state.view && state.view !== "graph") params.append("view", state.view);
        return params;
    };
    const writeUrlState = (state, container) => {
        const url = new URL(window.location.href);
        stateParams(url.searchParams, state);
        if (url.href !== window.location.href) {
            // Replace rather than push: Icinga keeps its own history entries,
            // and its state object is kept as it is
            window.history.replaceState(window.history.state, "", url.href);
        }
        // Icinga reloads a column from its data-icinga-url; keep that in step
        const column = container.closest("[data-icinga-url]");
        if (column && column.getAttribute("data-icinga-url") !== url.pathname + url.search) {
            column.setAttribute("data-icinga-url", url.pathname + url.search);
        }
    };

    Topologygraph.prototype = {

        initialize: function () {
            this.module.on('rendered', this.onRenderedContainer);
        },

        onRenderedContainer: function (event) {
            const container = document.getElementById('topologygraph-container');
            // in module configuration we don't have a graph, so return peacefully
            if (!container) {
                return;
            }

            // The host groups to graph (none: the default from the settings).
            // An answer for groups no longer chosen is dropped.
            let hostGroups = readUrlState().hostgroups;
            const STALE = {};
            const load = () => {
                const asked = hostGroups.join("\n");
                const params = new URLSearchParams();
                hostGroups.forEach(name => params.append("hostgroup", name));
                const query = params.toString();
                return fetch(window.location.pathname + "/index/data" + (query ? "?" + query : ""),
                    {cache: "no-store", headers: {Accept: "application/json"}})
                    .then(response => {
                        if (!response.ok) throw new Error("HTTP " + response.status);
                        return response.json();
                    })
                    .then(data => {
                        if (hostGroups.join("\n") !== asked) throw STALE;
                        return data;
                    });
            };
            const time = () => new Date().toLocaleTimeString();

            // Only one refresh loop at a time, even if Icinga renders us again
            if (this.stopRefresh) this.stopRefresh();

            // Build the (empty) viewport straight away, so there is something
            // to see while Icinga is asked for the data
            // Other host groups chosen on the page: load their graph
            const changeHostGroups = groups => {
                hostGroups = groups;
                graph.progress("Loading hosts from Icinga\u2026", 0.15);
                load().then(data => {
                    if (!graph.isConnected()) return;
                    graph.setData(data, true);
                    graph.setStatus("Updated " + time());
                }).catch(error => {
                    if (error !== STALE && graph.isConnected()) {
                        graph.progressFailed("Could not load the host groups (" + error.message + ")");
                    }
                });
            };
            const graph = this.mount(container, {onHostGroups: changeHostGroups});
            graph.progress("Loading hosts from Icinga\u2026", 0.15);

            load().then(data => {
                if (!graph.isConnected()) return;
                graph.progress("Received " + (data.nodes || []).length + " hosts\u2026", 0.4);
                graph.setData(data);
                graph.setStatus("Updated " + time());

                let busy = false;
                let timer = null;
                const stop = () => {
                    clearInterval(timer);
                    document.removeEventListener("visibilitychange", onVisible);
                    if (this.stopRefresh === stop) this.stopRefresh = null;
                };
                const refresh = () => {
                    if (!graph.isConnected()) {
                        stop(); // navigated away
                        return;
                    }
                    if (document.hidden || busy) return;
                    busy = true;
                    load().then(fresh => {
                        if (!graph.isConnected()) return;
                        graph.setData(fresh);
                        graph.setStatus("Updated " + time());
                        // Follow a changed refresh interval setting
                        if (refreshInterval(fresh) !== interval) {
                            interval = refreshInterval(fresh);
                            clearInterval(timer);
                            timer = setInterval(refresh, interval);
                        }
                    }).catch(error => {
                        if (error !== STALE && graph.isConnected()) graph.setStatus("Update failed, retrying");
                    }).finally(() => { busy = false; });
                };
                // Catch up straight away when the tab becomes visible again
                const onVisible = () => { if (!document.hidden) refresh(); };
                document.addEventListener("visibilitychange", onVisible);
                let interval = refreshInterval(data);
                timer = setInterval(refresh, interval);
                this.stopRefresh = stop;
            }).catch(error => {
                if (graph.isConnected()) {
                    // (no STALE here: nothing can be chosen before the first answer)
                    graph.progressFailed("Could not load the graph (" + error.message + "). Reload the page to try again.");
                }
            });
        },

        /**
         * Build the zoomable viewport in container and return an API to feed it
         * data: {setData(data), setStatus(text), isConnected()}.
         *
         * The viewport fills the browser window below its top edge, reaching
         * into the surrounding padding so there is no border around it. The
         * graph is laid out to match the viewport's shape and re-laid out when
         * the viewport changes size (unless the user has zoomed or panned),
         * when entering or leaving full screen, and when the shown subset or
         * the hosts and dependencies change. State-only changes recolour the
         * drawing in place.
         *
         * Controls: a picker to show only one bottom-level host and everything
         * above it, zoom in/out, fit, 100% and full screen. Scroll (or pinch) to
         * zoom around the pointer, drag to move; Shift + scroll also moves the
         * diagram.
         */
        mount: function (container, options = {}) {
            const navigation = document.getElementById("navigation");
            const textColor = (navigation && rgbToHex(getComputedStyle(navigation).getPropertyValue('color').trim())) || "#535353";

            // Labels get an outline in the page background colour so arrows
            // passing behind them don't hide the text
            let background = null;
            for (let el = container; el; el = el.parentElement) {
                const bg = getComputedStyle(el).backgroundColor;
                if (bg && bg !== "transparent" && !/rgba\(.*,\s*0\)$/.test(bg)) {
                    background = bg;
                    break;
                }
            }


            const viewport = document.createElement("div");
            viewport.className = "topologygraph-viewport";
            if (background) viewport.style.backgroundColor = background;

            const svg = d3.select(viewport).append("svg")
                .attr("width", "100%")
                .attr("height", "100%")
                .attr("style", "display: block; touch-action: none; font: " + FONT_SIZE + "px sans-serif;");
            const defs = svg.append("defs");
            // One arrowhead per arrow colour
            const arrowColours = [COLOURS.edge, COLOURS.down, COLOURS.unreachable, COLOURS.edgeOutside];
            const markerFor = colour => "url(#topologygraph-arrow-" + arrowColours.indexOf(colour) + ")";
            // A hollow diamond where a synthetic host's members meet it
            const diamondColours = [COLOURS.edge, COLOURS.edgeOutside, COLOURS.warning, COLOURS.down];
            const diamondFor = colour => "url(#topologygraph-diamond-" + Math.max(0, diamondColours.indexOf(colour)) + ")";
            diamondColours.forEach((colour, i) => {
                const diamond = defs.append("marker")
                    .attr("id", "topologygraph-diamond-" + i)
                    .attr("viewBox", "0 -4 12 8")
                    .attr("markerUnits", "userSpaceOnUse")
                    .attr("markerWidth", 12)
                    .attr("markerHeight", 8)
                    // Just clear of the dot and its service ring
                    .attr("refX", -9)
                    .attr("refY", 0)
                    .attr("orient", "auto");
                diamond.append("path")
                    .attr("d", "M0.6,0L6,-3.4L11.4,0L6,3.4Z")
                    .attr("fill", background || "#fff")
                    .attr("stroke", colour)
                    .attr("stroke-width", 1.2);
            });
            // A small hollow circle where a child's alternative parents fork off
            const forkFor = colour => "url(#topologygraph-fork-" + Math.max(0, diamondColours.indexOf(colour)) + ")";
            diamondColours.forEach((colour, i) => {
                const fork = defs.append("marker")
                    .attr("id", "topologygraph-fork-" + i)
                    .attr("viewBox", "-4 -4 8 8")
                    .attr("markerUnits", "userSpaceOnUse")
                    .attr("markerWidth", 8)
                    .attr("markerHeight", 8)
                    // Just clear of the dot and its service ring
                    .attr("refX", -13)
                    .attr("refY", 0)
                    .attr("orient", "auto");
                fork.append("circle")
                    .attr("r", 3.2)
                    .attr("fill", background || "#fff")
                    .attr("stroke", colour)
                    .attr("stroke-width", 1.2);
            });
            arrowColours.forEach((colour, i) => {
                const id = "topologygraph-arrow-" + i;
                defs.append("marker")
                    .attr("id", id)
                    .attr("viewBox", "0 -5 10 10")
                    // The tip touches the end of the parent's label or its box
                    .attr("refX", 10)
                    .attr("refY", 0)
                    .attr("markerWidth", 6)
                    .attr("markerHeight", 6)
                    .attr("orient", "auto")
                    .append("path")
                    .attr("d", "M0,-5L10,0L0,5")
                    .attr("fill", colour);
            });
            // zoomLayer carries the zoom/pan transform; content shifts the drawing
            // so its cropped top edge sits at y = 0
            const zoomLayer = svg.append("g");
            const content = zoomLayer.append("g");

            // Loading progress: a card in the middle until there is a drawing,
            // then a slim bar at the top while the graph is laid out again.
            // The moving highlight is a CSS transform animation, which the
            // browser keeps running even while the layout calculation is busy.
            const loading = document.createElement("div");
            loading.className = "topologygraph-loading";
            loading.hidden = true;
            loading.setAttribute("role", "status");
            const loadingText = document.createElement("div");
            loadingText.className = "topologygraph-loading-text";
            const loadingBar = document.createElement("div");
            loadingBar.className = "topologygraph-loading-bar";
            const loadingFill = document.createElement("div");
            loadingFill.className = "topologygraph-loading-fill";
            loadingBar.append(loadingFill);
            loading.append(loadingText, loadingBar);
            viewport.append(loading);
            const progress = (text, fraction) => {
                loading.hidden = false;
                loading.classList.toggle("topologygraph-loading-first", previous === null);
                loading.classList.remove("topologygraph-loading-failed");
                loadingText.textContent = text;
                loadingFill.style.width = Math.round(Math.max(0.05, Math.min(1, fraction)) * 100) + "%";
            };
            const progressDone = () => { loading.hidden = true; };
            const progressFailed = text => {
                progress(text, 1);
                loading.classList.add("topologygraph-loading-failed");
            };
            // Resolves after the browser has had a chance to paint
            const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

            const emptyMessage = document.createElement("p");
            emptyMessage.className = "topologygraph-empty";
            emptyMessage.hidden = true;
            viewport.append(emptyMessage);

            // Size of the current drawing, and whether the user has taken over the view
            let width = 1, height = 1;
            let userMoved = false;

            const zoom = d3.zoom()
                .scaleExtent([0.1, 4])
                // The wheel zooms around the pointer; with Shift held it moves the
                // diagram instead (see wheel.pan below)
                .filter(event => event.type === "wheel" ? !event.shiftKey : !event.button)
                // Gentle steps for a mouse wheel; trackpad pinches send small
                // deltas, so those get boosted to feel natural
                .wheelDelta(event => {
                    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode ? 100 : 1);
                    return -delta * 0.002 * (Math.abs(delta) < 40 ? 5 : 1);
                })
                .on("zoom", event => {
                    zoomLayer.attr("transform", event.transform);
                    if (event.sourceEvent) userMoved = true;
                });
            svg.call(zoom).on("dblclick.zoom", null);

            // Shift + scroll moves the diagram. Some browsers turn Shift + wheel
            // into a sideways scroll (deltaX), so take whichever is set and move
            // vertically for deltaY and sideways for deltaX.
            svg.on("wheel.pan", event => {
                if (!event.shiftKey) return;
                const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
                const dx = event.deltaX * unit;
                const dy = event.deltaY * unit;
                const before = d3.zoomTransform(svg.node());
                zoom.translateBy(svg, -dx / before.k, -dy / before.k);
                const after = d3.zoomTransform(svg.node());
                // Only keep the scroll if the diagram actually moved; at its edges
                // the page scrolls instead
                if (Math.abs(after.x - before.x) > 0.5 || Math.abs(after.y - before.y) > 0.5) {
                    userMoved = true;
                    event.preventDefault();
                }
            }, {passive: false});

            // Bands kept clear for the controls (top) and the hint (bottom), so
            // the fitted diagram never sits underneath them
            const reservedTop = 34, reservedBottom = 18;
            // The unfolded quick links (top left) keep a band clear on the
            // left too, so the fitted diagram starts right of them
            const reservedLeft = () => linkBox.parentNode === viewport && !linkBox.hidden && !linksFolded
                ? Math.min(linkBox.offsetLeft + linkBox.offsetWidth + 8, viewport.clientWidth / 3) : 0;
            const drawingArea = () => {
                const left = reservedLeft();
                return {
                    left,
                    width: Math.max(0, viewport.clientWidth - left),
                    height: Math.max(0, viewport.clientHeight - reservedTop - reservedBottom)
                };
            };

            const fit = animate => {
                const area = drawingArea();
                if (!area.width || !area.height) return;
                const k = Math.min(area.width / width, area.height / height, 1);
                const t = d3.zoomIdentity
                    .translate(area.left + (area.width - width * k) / 2, reservedTop + (area.height - height * k) / 2)
                    .scale(k);
                // animate: true for the Fit button, or a duration in ms
                const duration = typeof animate === "number" ? animate : 250;
                (animate ? svg.transition().duration(duration).ease(d3.easeCubicInOut) : svg).call(zoom.transform, t);
                userMoved = false;
            };

            // What is drawn (hosts, arrows, boxes, lanes), in the zoom's
            // coordinates: Width and Height fit this rather than the layout's
            // padded size, so the diagram itself takes the 90%
            const drawnBox = () => {
                const box = content.node().getBBox();
                const t = /translate\(([-\d.e]+),([-\d.e]+)\)/.exec(content.attr("transform") || "") || [0, 0, 0];
                return box.width && box.height
                    ? {x: box.x + +t[1], y: box.y + +t[2], width: box.width, height: box.height}
                    : {x: 0, y: 0, width, height};
            };

            // Scale the diagram to 90% of the window's height (zooming in past
            // 100% if it is short), centred vertically, so a margin above and
            // below shows where it ends. The point of the diagram in the middle
            // of the view stays there, so its sides are a sideways drag away; a
            // diagram that is then narrower than the window is centred.
            const fitHeight = () => {
                const area = drawingArea();
                if (!area.width || !area.height) return;
                const box = drawnBox();
                const [min, max] = zoom.scaleExtent();
                const k = Math.max(min, Math.min(max, 0.9 * area.height / box.height));
                const now = d3.zoomTransform(svg.node());
                const centre = area.left + area.width / 2;
                const middle = (centre - now.x) / now.k; // in the zoom's own coordinates
                const x = box.width * k <= area.width
                    ? centre - (box.x + box.width / 2) * k
                    : centre - middle * k;
                const y = reservedTop + area.height / 2 - (box.y + box.height / 2) * k;
                svg.transition().duration(250).ease(d3.easeCubicInOut).call(zoom.transform, d3.zoomIdentity.translate(x, y).scale(k));
            };

            // The same for the width: 90% of the window's width, centred,
            // keeping the point of the diagram in the vertical middle of the
            // view there (a diagram then shorter than the window is centred)
            const fitWidth = () => {
                const area = drawingArea();
                if (!area.width || !area.height) return;
                const box = drawnBox();
                const [min, max] = zoom.scaleExtent();
                const k = Math.max(min, Math.min(max, 0.9 * area.width / box.width));
                const now = d3.zoomTransform(svg.node());
                const middle = (reservedTop + area.height / 2 - now.y) / now.k;
                const y = box.height * k <= area.height
                    ? reservedTop + area.height / 2 - (box.y + box.height / 2) * k
                    : reservedTop + area.height / 2 - middle * k;
                const x = area.left + area.width / 2 - (box.x + box.width / 2) * k;
                svg.transition().duration(250).ease(d3.easeCubicInOut).call(zoom.transform, d3.zoomIdentity.translate(x, y).scale(k));
            };

            // --- Data, subset and drawing ---------------------------------------

            let fullData = {nodes: [], links: []};
            let graphedGroups = []; // the host groups in the data, as the server chose them
            let offeredGroups = []; // [{name, label}] that can be chosen
            let ignoredGroups = []; // asked for, but not offered
            const urlState = readUrlState();
            let selected = urlState.hosts; // ticked host names
            let selectedGroups = urlState.hostgroups; // chosen host groups (none: the default)
            const selectionNames = () => selected;
            let notifiedOnly = urlState.notifiedOnly; // ignore services with notifications disabled
            let collapsed = urlState.collapsed; // synthetic hosts' members folded into them
            let showKinds = urlState.showKinds; // vars.kind in front of the names
            let shortOn = urlState.shortNames; // common domain suffixes dropped from the names
            let shortened = new Map(); // full name -> short name, for all hosts known
            let lanesOn = urlState.lanes; // lanes by host group (standard layout)
            let segmentsOn = urlState.segments; // segments side by side (standard layout)
            let envsOn = urlState.environments; // split top to bottom by environment
            let viewMode = urlState.view; // "graph", or business processes as "tiles" or a "tree"
            let envPatterns = []; // environment bands, top to bottom, from the settings: [{patterns, label}]
            let lanePatterns = []; // host group patterns that make lanes, from the settings
            let laneOther = "shared"; // hosts in none of them: with those in several ("shared") or "separate"
            let segments = []; // host group patterns that make segments, left to right, from the settings
            let folded = new Map(); // synthetic host -> members left out, when collapsed
            const viewOptions = () => ({notifiedOnly, collapsed, showKinds, shortNames: shortOn, lanes: lanesOn, segments: segmentsOn,
                environments: envsOn, view: viewMode});
            const updateUrl = () => {
                writeUrlState(Object.assign({hosts: selected, hostgroups: selectedGroups}, viewOptions()), container);
                // The host group links carry the same options
                renderLinks();
            };
            // The service summary to show: all services, or only those with
            // notifications enabled (falls back if the server doesn't send it)
            const serviceSummary = d => notifiedOnly && d.services_notified !== undefined ? d.services_notified : d.services;
            // The ring around a host's dot: the worst service problem, the
            // unhandled one if there is one (allHandled: dashed and faded)
            const ringState = d => {
                const summary = serviceSummary(d);
                return summary && (summary.worst_unhandled || (summary.worst && summary.worst !== "ok" ? summary.worst : null));
            };
            const allHandled = d => !!serviceSummary(d) && !serviceSummary(d).worst_unhandled;
            let drawn = null; // {structure, update(data)} for what is on screen
            let laidOutFor = {width: 0, height: 0};

            // Nothing ticked: everything; otherwise the ticked hosts and
            // everything above them
            const visibleData = () => {
                const names = selectionNames();
                let base = fullData;
                folded = new Map();
                if (collapsed) ({data: base, folded} = collapseMembers(fullData));
                const shown = names.filter(name => base.nodes.some(n => n.name === name));
                return shown.length ? subsetAbove(base, shown) : base;
            };

            // Lanes and segments from host groups (standard
            // layout only; see computeStandardLayout)
            const laneOf = n => {
                const matched = [];
                lanePatterns.forEach(pattern => {
                    const re = globRegex(pattern);
                    (n.groups || []).filter(g => re.test(g)).sort().forEach(g => { if (!matched.includes(g)) matched.push(g); });
                });
                // Lanes in the order of the settings. By default, hosts in
                // several of the groups and hosts in none share one lane in the
                // middle ("dc1 + dc2" between dc1 and dc2); with the setting
                // "separate", each combination gets a lane between its groups'
                // and hosts in none a lane "other" at the bottom.
                const index = group => lanePatterns.findIndex(p => globRegex(p).test(group));
                if (matched.length === 1) return {key: matched[0], label: matched[0], order: index(matched[0])};
                if (laneOther !== "separate") {
                    return {
                        key: "\u0000shared",
                        label: lanePatterns.length === 2 ? lanePatterns.join(" + ") : "shared",
                        order: (lanePatterns.length - 1) / 2 + 1e-6
                    };
                }
                if (!matched.length) return {key: "", label: "other", order: 1e9};
                const key = matched.join(" + ");
                return {key, label: key, order: d3.mean(matched, index) + 1e-6};
            };
            // A host's segment: the first (leftmost) of the segments whose host
            // group it is in, e.g. red for a host in both red and amber
            const rankOf = n => segments.findIndex(pattern => (n.groups || []).some(g => globRegex(pattern).test(g)));
            const laneKeys = data => new Set((data.nodes || []).map(n => laneOf(n).key));
            // A host's environment band: the first in the settings' order with
            // a host group it is in ("prod + preprod": either); hosts in none
            // share "other" at the bottom
            const envOf = n => {
                const index = envPatterns.findIndex(band => band.patterns.some(pattern =>
                    (n.groups || []).some(g => globRegex(pattern).test(g))));
                return index < 0 ? {key: "\u0000other", label: "other", order: 1e9}
                    : {key: envPatterns[index].label, label: envPatterns[index].label, order: index};
            };
            const layoutRegions = () => ({
                laneOf: lanesOn && lanePatterns.length ? laneOf : null,
                rankOf: segmentsOn && segments.length ? rankOf : null,
                segments
            });

            // Re-layouts animate from the previous positions (unless the
            // viewer asked their system for reduced motion)
            const ANIMATE_MS = 450;
            const reducedMotion = () => !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            let previous = null; // {coords, top} of the drawing on screen
            const smoothLink = d3.linkHorizontal().x(p => p.x).y(p => p.y);
            let drawToken = 0;   // a newer draw() supersedes one still waiting to start

            let hasData = false; // nothing to lay out until the first data arrives

            const draw = view => {
                if (!hasData) return;
                if (viewMode !== "graph") {
                    renderProcess();
                    return;
                }
                const token = ++drawToken;
                const data = visibleData();
                // Drawn as a member (bold, solid dot, blue arrows): hosts in the
                // graphed host groups (older servers called this "synthetic")
                const nodes = (data.nodes || []).map(n => Object.assign({}, n, {
                    inGroup: !!(n.member !== undefined ? n.member : n.synthetic),
                    kindLabel: showKinds && n.kind ? n.kind + " / " : "",
                    label: shortOn ? shortened.get(n.label) || n.label : n.label,
                    fullLabel: n.label
                }));
                const links = data.links || [];
                emptyMessage.hidden = nodes.length > 0;
                emptyMessage.textContent = graphedGroups.length > 1
                    ? `No hosts found in the host groups ${graphedGroups.join(", ")}.`
                    : `No hosts found in the "${graphedGroups[0] || ""}" host group.`;
                laidOutFor = {width: viewport.clientWidth, height: viewport.clientHeight};
                const area = drawingArea();
                if (!nodes.length) {
                    content.selectAll("*").remove();
                    previous = null;
                    progressDone();
                    drawn = {structure: structureOf(data), update: () => {}, restyle: () => {}};
                    return;
                }

                const standard = () => envsOn && envPatterns.length
                    ? computeEnvironments(nodes, links, area, Object.assign({envOf}, layoutRegions()))
                    : computeStandardLayout(nodes, links, area, layoutRegions());
                const current = () => token === drawToken && viewport.isConnected;
                const laying = `Laying out ${nodes.length} host${nodes.length === 1 ? "" : "s"}\u2026`;
                // The current drawing stays until the new layout is ready. Show
                // progress first and let the browser paint it, because the
                // layout calculation keeps the page busy.
                progress(laying, 0.6);
                afterPaint().then(() => {
                    if (!current()) return;
                    render(standard(), nodes, links, data, view);
                });
            };

            const render = (geo, nodes, links, data, view) => {
                const animate = previous !== null && !reducedMotion();
                const before = previous;
                content.selectAll("*").remove();
                width = geo.width;
                height = geo.height;
                content.attr("transform", `translate(0,${-geo.top})`);
                const margin = 40;
                // Up to half a window past each edge: zooming in on a diagram smaller
                // than the window then never forces it back to the centre
                const padX = Math.max(margin, viewport.clientWidth / 2), padY = Math.max(margin, viewport.clientHeight / 2);
                zoom.translateExtent([[-padX, -padY], [width + padX, height + padY]]);

                const nodeByName = new Map(nodes.map(n => [n.name, n]));
                // Arrows take the colour of a child that is down or unreachable;
                // handled problems are faded
                // An arrow into a box is for all of its hosts: the worst of them
                // decides its colour
                const childrenOfEdge = e => (e.children || [e.child]).map(name => nodeByName.get(name)).filter(Boolean);
                const childOf = e => {
                    const children = childrenOfEdge(e);
                    return children.find(c => isProblem(c) && !isHandled(c)) || children.find(c => isProblem(c)) || children[0];
                };
                // Two kinds of arrows: between hosts of the group (blue), and
                // dependencies with a host outside the group at either end
                // (gray). Arrows into a host that is down or unreachable keep
                // that colour either way.
                const outside = e => childrenOfEdge(e).some(c => !c.inGroup)
                    || e.parents.some(p => nodeByName.has(p) && !nodeByName.get(p).inGroup);
                // A synthetic host's members meeting it: membership, not
                // dependency. Coloured by whether the aggregate holds, not by
                // the host's own state.
                const aggregateOf = e => {
                    if ((e.children || [e.child]).length !== 1) return null;
                    const aggregate = (childOf(e) || {}).aggregate;
                    return aggregate && e.parents.every(p => aggregate.members.includes(p)) ? aggregate : null;
                };
                const normalColour = e => outside(e) ? COLOURS.edgeOutside : COLOURS.edge;

                // Redundancy groups: a child needs any one parent of a group.
                // Per child and group, its parents in that group.
                const redundancy = new Map();
                links.forEach(l => {
                    if (!l.redundancy_group || !nodeByName.has(l.source) || !nodeByName.has(l.target)) return;
                    if (!redundancy.has(l.target)) redundancy.set(l.target, new Map());
                    const groups = redundancy.get(l.target);
                    if (!groups.has(l.redundancy_group)) groups.set(l.redundancy_group, []);
                    groups.get(l.redundancy_group).push(l.source);
                });
                const parentUp = name => stateName(nodeByName.get(name)) === "up";
                // A parent down in a downtime still counts as available, as
                // the aggregator counts such members
                const parentAvailable = name => parentUp(name) || inPlannedDowntime(nodeByName.get(name));
                // ok, or "degraded" (this branch's parents are down or in a
                // downtime, while the group still has one available), or
                // "failed" (no parent of the group is available)
                const redundancyHealth = e => {
                    const groupParents = new Set();
                    (e.children || [e.child]).forEach(c => {
                        ((redundancy.get(c) || new Map()).get(e.redundancy) || []).forEach(p => groupParents.add(p));
                    });
                    if (![...groupParents].some(parentAvailable)) return "failed";
                    return e.parents.some(parentUp) ? "ok" : "degraded";
                };
                const forkOf = e => !aggregateOf(e) && e.redundancy ? e.redundancy : null;
                // An ordinary arrow from a box with some, but not all, of its
                // hosts down: dashed in the problem colour (solid when all are)
                const partlyDown = e => {
                    if (aggregateOf(e) || forkOf(e)) return false;
                    const children = childrenOfEdge(e);
                    const down = children.filter(c => isProblem(c)).length;
                    return children.length > 1 && down > 0 && down < children.length;
                };
                const dashesOf = e => aggregateOf(e) ? "1.5,3" : forkOf(e) ? "6,3" : partlyDown(e) ? "4,3" : null;
                const arrowColour = e => {
                    const aggregate = aggregateOf(e);
                    if (aggregate) {
                        const health = aggregateHealth(aggregate);
                        return health === "failed" ? COLOURS.down : health === "degraded" ? COLOURS.warning : normalColour(e);
                    }
                    if (forkOf(e)) {
                        const health = redundancyHealth(e);
                        if (health === "failed") return COLOURS.down;
                        if (health === "degraded") return COLOURS.warning;
                    }
                    return isProblem(childOf(e)) ? stateColor(childOf(e)) : normalColour(e);
                };
                const arrowOpacity = e => {
                    const aggregate = aggregateOf(e);
                    if (aggregate) return aggregateHealth(aggregate) === "ok" ? 0.5 : 0.85;
                    if (forkOf(e) && redundancyHealth(e) !== "ok") return 0.85;
                    return !isProblem(childOf(e)) ? 0.5 : isHandled(childOf(e)) ? 0.35 : 0.85;
                };
                const arrowRank = e => {
                    const aggregate = aggregateOf(e);
                    if (aggregate) return {ok: 0, degraded: 1, failed: 2}[aggregateHealth(aggregate)];
                    if (forkOf(e) && redundancyHealth(e) !== "ok") return {degraded: 1, failed: 2}[redundancyHealth(e)];
                    return !isProblem(childOf(e)) ? 0 : isHandled(childOf(e)) ? 1 : 2;
                };

                // Boxes stay unfilled so an edge from an outer box can be followed
                // across inner ones back to where it starts
                // Segments that can't be kept apart: say why
                const conflicts = geo.segmentConflicts || [];
                const conflictText = c => `${c.child} (${c.childSegment}) depends on ${c.parent} (${c.parentSegment})`
                    + (c.via.length ? " via " + c.via.join(", ") : "");
                // ... or why there is no divider between two of them
                const problems = geo.dividerProblems || [];
                segmentNote.textContent = conflicts.length
                    ? "Segments not drawn: " + conflictText(conflicts[0])
                        + (conflicts.length > 1 ? ` and ${conflicts.length - 1} more` : "") + " \u00b7 "
                    : problems.length
                        ? problems.map(p => `No divider between ${p.left} and ${p.right}: ${p.leftHost} (${p.left}) reaches past `
                            + `${p.rightHost} (${p.right})`).join("; ") + " \u00b7 "
                        : "";
                if (conflicts.length && window.console) {
                    console.info("topologygraph: segments not drawn because of these dependencies:\n"
                        + conflicts.map(conflictText).join("\n"));
                }

                // Lanes (dotted bands with their label) and the dividers between
                // segments, behind everything else
                const regions = content.append("g").attr("class", "topologygraph-regions");

                // A pastel tint per segment (red, amber, green, blue), between
                // the dividers and within the lanes' outlines (or one band
                // around the drawing without lanes), never on the page itself
                // An area is the whole drawing, or each environment: its own
                // lanes, segments and dividers
                const areas = geo.environments || [{
                    lanes: geo.lanes || [], dividers: geo.dividers || [], segmentExtents: geo.segmentExtents || {},
                    top: geo.top, y1: geo.top + geo.height
                }];
                const tinted = []; // [{bands, columns}], for tintAt
                areas.forEach(area => {
                    // Each segment over its own hosts, reaching to a divider
                    // where there is one: a segment without a divider (only
                    // one shown, or no room for a straight one) is still tinted
                    const extents = area.segmentExtents;
                    const columns = Object.keys(extents).map(name => {
                        const before = area.dividers.find(d => d.right === name);
                        const after = area.dividers.find(d => d.left === name);
                        return {
                            x0: Math.max(4, before ? before.x : extents[name].x0),
                            x1: Math.min(geo.width - 4, after ? after.x : extents[name].x1),
                            name
                        };
                    }).filter(c => SEGMENT_TINTS[String(c.name).toLowerCase()] && c.x1 > c.x0);
                    const bands = area.lanes.length
                        ? area.lanes.map(b => ({y0: b.y0 + 2, y1: b.y1 - 2}))
                        : [{y0: area.top + 2, y1: area.y1 - 2}];
                    if (columns.length) {
                        tinted.push({bands, columns});
                        bands.forEach((band, i) => {
                            const id = "topologygraph-band-" + (++bandClipCount) + "-" + i;
                            regions.append("clipPath").attr("id", id).append("rect")
                                .attr("x", 4).attr("y", band.y0)
                                .attr("width", Math.max(0, geo.width - 8)).attr("height", Math.max(0, band.y1 - band.y0))
                                .attr("rx", 10);
                            const tints = regions.append("g").attr("clip-path", `url(#${id})`);
                            columns.forEach(c => tints.append("rect")
                                .attr("class", "topologygraph-segment-tint")
                                .attr("data-segment", c.name)
                                .attr("x", c.x0).attr("y", band.y0)
                                .attr("width", Math.max(0, c.x1 - c.x0)).attr("height", Math.max(0, band.y1 - band.y0))
                                .attr("fill", SEGMENT_TINTS[String(c.name).toLowerCase()])
                                .attr("fill-opacity", TINT_OPACITY));
                        });
                    }
                    area.lanes.forEach(band => {
                        regions.append("rect")
                            .attr("class", "topologygraph-lane")
                            .attr("x", 4)
                            .attr("y", band.y0 + 2)
                            .attr("width", Math.max(0, geo.width - 8))
                            .attr("height", Math.max(0, band.y1 - band.y0 - 4))
                            .attr("rx", 10)
                            .attr("fill", "none")
                            .attr("stroke", textColor)
                            .attr("stroke-opacity", 0.35)
                            .attr("stroke-dasharray", "3,4");
                        regions.append("text")
                            .attr("class", "topologygraph-lane-label")
                            .attr("x", 14)
                            .attr("y", band.y0 + 14)
                            .attr("font-size", 11)
                            .attr("fill", textColor)
                            .attr("fill-opacity", 0.7)
                            .text(band.label);
                    });
                    area.dividers.forEach(divider => {
                        const y0 = area.top + 2, y1 = area.y1 - 2;
                        regions.append("line")
                            .attr("class", "topologygraph-divider")
                            .attr("x1", divider.x).attr("x2", divider.x)
                            .attr("y1", y0).attr("y2", y1)
                            .attr("stroke", textColor)
                            .attr("stroke-opacity", 0.4)
                            .attr("stroke-dasharray", "6,4");
                        [[divider.left, "end", -6], [divider.right, "start", 6]].forEach(([label, anchor, dx]) => regions.append("text")
                            .attr("class", "topologygraph-divider-label")
                            .attr("x", divider.x + dx)
                            .attr("y", y0 + 10)
                            .attr("text-anchor", anchor)
                            .attr("font-size", 11)
                            .attr("fill", textColor)
                            .attr("fill-opacity", 0.7)
                            .text(label));
                    });
                    // An environment: a solid outline and its name above it
                    if (area.label !== undefined) {
                        regions.append("rect")
                            .attr("class", "topologygraph-environment")
                            .attr("x", 0.5)
                            .attr("y", area.y0 + 0.5)
                            .attr("width", Math.max(0, geo.width - 1))
                            .attr("height", Math.max(0, area.y1 - area.y0))
                            .attr("rx", 12)
                            .attr("fill", "none")
                            .attr("stroke", textColor)
                            .attr("stroke-opacity", 0.5);
                        regions.append("text")
                            .attr("class", "topologygraph-environment-label")
                            .attr("x", 12)
                            .attr("y", area.y0 + 15)
                            .attr("font-size", 12)
                            .attr("font-weight", "bold")
                            .attr("fill", textColor)
                            .attr("fill-opacity", 0.85)
                            .text(area.label);
                    }
                });
                // The tint under a point, for the name plates
                const tintAt = (x, y) => {
                    for (const {bands, columns} of tinted) {
                        if (!bands.some(b => y > b.y0 && y < b.y1)) continue;
                        const column = columns.find(c => x > c.x0 && x < c.x1);
                        if (column) return SEGMENT_TINTS[String(column.name).toLowerCase()];
                    }
                    return null;
                };

                const boxRects = content.append("g")
                    .attr("fill", "none")
                    .attr("stroke", textColor)
                    .attr("stroke-opacity", 0.45)
                    .attr("stroke-width", 1.2)
                    .selectAll("rect")
                    .data(geo.boxes)
                    .join("rect")
                    .attr("class", "topologygraph-box")
                    .attr("x", b => b.x0)
                    .attr("y", b => b.y0)
                    .attr("width", b => b.x1 - b.x0)
                    .attr("height", b => b.y1 - b.y0)
                    .attr("rx", 7)
                    .attr("ry", 7);

                const edgePaths = content.append("g")
                    .attr("fill", "none")
                    .attr("stroke-width", 1.6)
                    .selectAll("path")
                    .data(geo.edges)
                    .join("path")
                    // Membership lines: thinner and dotted, a diamond at the
                    // synthetic host instead of an arrowhead
                    .classed("topologygraph-aggregate", e => !!aggregateOf(e))
                    // Alternatives (a redundancy group): dashed, forking off a
                    // small circle at the child
                    .classed("topologygraph-redundant", e => !!forkOf(e))
                    .attr("stroke-width", e => aggregateOf(e) ? 1.4 : null)

                    .attr("stroke-linecap", e => aggregateOf(e) ? "round" : null);
                // The legend explains membership lines while any are drawn
                memberLegend.hidden = !geo.edges.some(e => aggregateOf(e));
                redundancyLegend.hidden = !geo.edges.some(e => forkOf(e));
                edgePaths
                    // A smooth curve between the two ends
                    // Drawn from the child to the parent, so the arrowhead
                    // points at the parent (the layout keeps edges parent first)
                    .attr("d", e => smoothLink({source: e.target, target: e.source}));

                const node = content.append("g")
                    .selectAll("a")
                    .data(nodes)
                    .join("a")
                    .attr("href", d => d.link)
                    .attr("transform", d => {
                        // When animating, start where the host was before
                        const old = animate && before.coords.get(d.name);
                        const p = old ? {x: old.x, y: old.y - before.top + geo.top} : geo.coords.get(d.name);
                        return `translate(${p.x},${p.y})`;
                    });

                const titles = node.append("title");

                // A ring around the dot for the worst service problem: solid for
                // unhandled problems, dashed and faded if all are handled
                const rings = node.append("circle")
                    .attr("r", 8.5)
                    .attr("fill", "none")
                    .attr("stroke-width", 2);

                const circles = node.append("circle")
                    .attr("r", 5)
                    .attr("stroke", d => d.inGroup ? "none" : textColor)
                    .attr("stroke-dasharray", "2,2");

                // A plate in the page background behind each name, so arrows
                // passing behind it don't hide the text. (An outline stroke on
                // the text itself would also be painted over the browser's
                // find-in-page and selection highlights, and smear them.)
                // (on a tinted segment, the page colour with that tint over it)
                const plates = node.append("rect")
                    .attr("class", "topologygraph-label-plate")
                    .attr("fill", d => {
                        const p = geo.coords.get(d.name);
                        const tint = p && tintAt(p.x - LABEL_OFFSET, p.y);
                        return tint && background ? blend(background, tint, TINT_OPACITY) : background || "none";
                    })
                    .attr("rx", 2);

                // Extra dots for a host's other objects (see mergeSources), each
                // with its own state, service ring and hover text
                const sourceDots = node.filter(d => extraSources(d) > 0).selectAll("g.topologygraph-source")
                    // (looked up through the host on each refresh, which replaces its sources)
                    .data(d => d.sources.slice(1).map((_, i) => ({owner: d, index: i + 1, x: -(i + 1) * SOURCE_STEP})))
                    .join("g")
                    .attr("class", "topologygraph-source")
                    .attr("transform", s => `translate(${s.x},0)`);
                const sourceTitles = sourceDots.append("title");
                const sourceRings = sourceDots.append("circle")
                    .attr("r", 8.5)
                    .attr("fill", "none")
                    .attr("stroke-width", 2);
                const sourceCircles = sourceDots.append("circle").attr("r", 5);

                // The name opens the host, the dot (and its service ring) the
                // host's services: one link per host, whose address changes
                // while the pointer is on the dot, so Icinga Web's own link
                // handling (and opening in a new tab) keeps working. The extra
                // dots open their own object's services.
                const sourceOf = s => (s.owner.sources || [])[s.index] || {};
                node.filter(d => !!d.services_link).append("circle")
                    .attr("class", "topologygraph-dot-link")
                    .attr("r", 9.5)
                    .attr("fill", "transparent")
                    .on("mouseenter", function (event, d) { this.parentNode.setAttribute("href", d.services_link); })
                    .on("mouseleave", function (event, d) { this.parentNode.setAttribute("href", d.link); });
                sourceDots.filter(s => !!sourceOf(s).services_link).append("circle")
                    .attr("class", "topologygraph-dot-link")
                    .attr("r", 9.5)
                    .attr("fill", "transparent")
                    .on("mouseenter", function (event, s) { this.closest("a").setAttribute("href", sourceOf(s).services_link); })
                    .on("mouseleave", function (event, s) { this.closest("a").setAttribute("href", s.owner.link); });

                const labels = node.append("text")
                    .attr("x", d => -LABEL_OFFSET - extraSources(d) * SOURCE_STEP)
                    .attr("dy", "0.32em")
                    .attr("text-anchor", "end")
                    .attr("font-weight", d => d.inGroup ? "bold" : "normal")
                    .attr("font-style", d => d.inGroup ? "normal" : "italic")
                    .each(function (d) {
                        const text = d3.select(this);
                        if (!d.kindLabel) {
                            text.text(d.label);
                            return;
                        }
                        // The kind first, muted, so the names stand out
                        text.append("tspan")
                            .attr("class", "topologygraph-kind")
                            .attr("font-size", FONT_SIZE)
                            .attr("font-weight", "normal")
                            .attr("font-style", "normal")
                            .attr("fill", textColor)
                            .attr("fill-opacity", 0.6)
                            .text(d.kindLabel);
                        text.append("tspan").text(d.label);
                    });

                // Size each plate to its name as drawn
                const labelLeft = new Map();
                labels.each(function (d) {
                    const box = this.getBBox();
                    labelLeft.set(d.name, box.x);
                    d3.select(this.parentNode).select("rect.topologygraph-label-plate")
                        .attr("x", box.x - 2)
                        .attr("y", box.y + 1)
                        .attr("width", box.width + 4)
                        .attr("height", Math.max(0, box.height - 2));
                });

                // Badge left of a synthetic host's name: members needed of all,
                // and how many are up
                const badges = node.filter(d => !!d.aggregate).append("g")
                    .attr("class", "topologygraph-badge");
                badges.append("rect")
                    .attr("rx", 7)
                    .attr("fill", background || "none")
                    .attr("stroke-width", 1);
                badges.append("text")
                    .attr("dy", "0.32em")
                    .attr("text-anchor", "end")
                    .attr("font-size", BADGE_FONT);

                // Everything that depends on host states, so a refresh can
                // recolour the drawing in place without touching the layout
                const applyStates = () => {
                    titles.text(d => [
                        d.name,
                        "state: " + stateName(d)
                            + (d.acknowledged ? ", acknowledged" : "")
                            + (d.in_downtime ? ", in downtime" : ""),
                        stateName(d) === "unreachable" ? "(down because a parent is down)" : null,
                        servicesText(serviceSummary(d), notifiedOnly),
                        // (the first line is the object name; the display name if it differs)
                        d.fullLabel !== d.name && d.fullLabel !== d.label ? "display name: " + d.fullLabel : null,
                        d.sources ? "objects: " + d.sources.map(s => s.name + " (" + stateName(s) + ")").join(", ") : null,
                        d.kind ? "kind: " + d.kind : null,
                        d.services_link ? "click: the name opens the host, the dot its services" : null,
                        rankOf(d) >= 0 ? "segment: " + segments[rankOf(d)]
                            : segmentsOn && segments.length ? "segment: none" : null,
                        d.zone ? "zone: " + d.zone : null,
                        d.aggregate ? d.aggregate.mode + ": needs " + aggregateText(d.aggregate)
                            + (d.aggregate.sources ? " (sources: " + d.aggregate.sources + ")" : "") : null,
                        d.aggregate && d.aggregate.result ? "aggregator: " + d.aggregate.result : null,
                        d.aggregate && d.aggregate.down.length ? "members down: " + d.aggregate.down.join(", ") : null,
                        d.aggregate && (d.aggregate.downtime || []).length
                            ? "members in downtime (count as healthy): " + d.aggregate.downtime.join(", ") : null,
                        folded.has(d.name) ? "members collapsed: " + folded.get(d.name).join(", ") : null,
                        ...[...(redundancy.get(d.name) || new Map())].map(([group, parents]) => {
                            const planned = parents.filter(p => !parentUp(p) && parentAvailable(p));
                            const down = parents.filter(p => !parentAvailable(p));
                            const notes = [down.length ? "down: " + down.join(", ") : null,
                                planned.length ? "in downtime: " + planned.join(", ") : null].filter(Boolean);
                            return "redundancy group " + group + ": " + (parents.length - down.length - planned.length) + " of "
                                + parents.length + " parents up" + (notes.length ? " (" + notes.join("; ") + ")" : "");
                        }),
                        d.aggregate && d.aggregate.unknown.length ? "members unknown or pending: " + d.aggregate.unknown.join(", ") : null,
                        d.inGroup ? null : graphedGroups.length > 1
                            ? "not in the host groups " + graphedGroups.join(", ")
                            : "not in the " + graphedGroups[0] + " host group"
                    ].filter(Boolean).join("\n"));
                    rings
                        .attr("display", d => ringState(d) ? null : "none")
                        .attr("stroke", d => COLOURS[ringState(d)] || "none")
                        .attr("stroke-dasharray", d => allHandled(d) ? "2,2" : null)
                        .attr("stroke-opacity", d => (allHandled(d) ? 0.6 : 1) * (d.in_downtime ? 0.6 : 1));
                    const badgeColour = d => ({ok: textColor, degraded: COLOURS.warning, failed: COLOURS.down})[aggregateHealth(d.aggregate)];
                    badges.select("text")
                        .attr("x", d => labelLeft.get(d.name) - BADGE_GAP - 4)
                        .attr("fill", badgeColour)
                        .text(d => aggregateText(d.aggregate));
                    badges.each(function (d) {
                        const box = d3.select(this).select("text").node().getBBox();
                        d3.select(this).select("rect")
                            .attr("x", box.x - 4)
                            .attr("y", -7)
                            .attr("width", box.width + 8)
                            .attr("height", 14)
                            .attr("stroke", badgeColour(d))
                            .attr("stroke-opacity", aggregateHealth(d.aggregate) === "ok" ? 0.45 : 1);
                    });
                    const src = s => (s.owner.sources || [])[s.index] || {};
                    sourceTitles.text(s => [
                        src(s).name,
                        "state: " + stateName(src(s))
                            + (src(s).acknowledged ? ", acknowledged" : "")
                            + (src(s).in_downtime ? ", in downtime" : ""),
                        servicesText(serviceSummary(src(s)), notifiedOnly),
                        src(s).zone ? "zone: " + src(s).zone : null
                    ].filter(Boolean).join("\n"));
                    sourceRings
                        .attr("display", s => ringState(src(s)) ? null : "none")
                        .attr("stroke", s => COLOURS[ringState(src(s))] || "none")
                        .attr("stroke-dasharray", s => allHandled(src(s)) ? "2,2" : null)
                        .attr("stroke-opacity", s => (allHandled(src(s)) ? 0.6 : 1) * (src(s).in_downtime ? 0.6 : 1));
                    sourceCircles
                        .attr("fill", s => stateColor(src(s)))
                        .attr("fill-opacity", s => isHandled(src(s)) || src(s).in_downtime ? 0.45 : 1);
                    circles
                        .attr("fill", d => stateColor(d))
                        // (in a downtime: lighter, as in Icinga Web, even when up)
                        .attr("fill-opacity", d => isHandled(d) || d.in_downtime ? 0.45 : 1);
                    labels
                        .attr("fill", d => d.inGroup ? stateColor(d) : textColor)
                        .attr("opacity", d => (d.inGroup ? 1 : 0.6) * (isHandled(d) || d.in_downtime ? 0.6 : 1));
                    edgePaths
                        .attr("stroke", arrowColour)
                        .attr("opacity", arrowOpacity)
                        .attr("stroke-dasharray", dashesOf)
                        .attr("marker-end", e => aggregateOf(e) ? "none" : markerFor(arrowColour(e)))
                        .attr("marker-start", e => aggregateOf(e) ? diamondFor(arrowColour(e))
                            : forkOf(e) ? forkFor(arrowColour(e)) : null)
                        // Unhandled problems are drawn last so they stay on top
                        .sort((a, b) => arrowRank(a) - arrowRank(b));
                };
                applyStates();

                // Hovering a host highlights everything above and below it (and
                // the arrows along those chains) and dims the rest
                const parentsOf = new Map(nodes.map(n => [n.name, []]));
                const childrenOf = new Map(nodes.map(n => [n.name, []]));
                links.forEach(l => {
                    if (!parentsOf.has(l.target) || !childrenOf.has(l.source)) return;
                    parentsOf.get(l.target).push(l.source);
                    childrenOf.get(l.source).push(l.target);
                });
                const reach = (start, next) => {
                    const seen = new Set();
                    const queue = [start];
                    while (queue.length) {
                        next.get(queue.shift()).forEach(n => {
                            if (!seen.has(n)) {
                                seen.add(n);
                                queue.push(n);
                            }
                        });
                    }
                    return seen;
                };
                const highlight = name => {
                    const above = reach(name, parentsOf);
                    const below = reach(name, childrenOf);
                    const related = new Set([name, ...above, ...below]);
                    const onChain = e => e.parents.some(p => (e.children || [e.child]).some(c =>
                        (above.has(p) && (c === name || above.has(c)))
                        || ((p === name || below.has(p)) && below.has(c))));
                    node.style("opacity", d => related.has(d.name) ? null : 0.15);
                    boxRects.style("opacity", b => b.names.some(n => related.has(n)) ? null : 0.15);
                    edgePaths.style("opacity", e => onChain(e) ? 1 : 0.06);
                };
                const clearHighlight = () => {
                    node.style("opacity", null);
                    boxRects.style("opacity", null);
                    edgePaths.style("opacity", null);
                };
                node.on("mouseenter.highlight", (event, d) => highlight(d.name))
                    .on("mouseleave.highlight", clearHighlight);

                drawn = {
                    structure: structureOf(data),
                    update: fresh => {
                        (fresh.nodes || []).forEach(n => {
                            const shown = nodeByName.get(n.name);
                            if (!shown) return;
                            shown.state = n.state;
                            shown.last_check = n.last_check;
                            shown.zone = n.zone;
                            shown.reachable = n.reachable;
                            shown.acknowledged = n.acknowledged;
                            shown.in_downtime = n.in_downtime;
                            shown.services = n.services;
                            shown.services_notified = n.services_notified;
                            shown.aggregate = n.aggregate;
                            shown.sources = n.sources;
                        });
                        applyStates();
                    },
                    // Recolour after the notified-services option changes
                    restyle: applyStates
                };

                // States may have been updated while the layout was worked out
                drawn.update(fullData);

                if (animate) {
                    const finalPosition = d => {
                        const p = geo.coords.get(d.name);
                        return `translate(${p.x},${p.y})`;
                    };
                    node.filter(d => before.coords.has(d.name))
                        .transition().duration(ANIMATE_MS).ease(d3.easeCubicInOut)
                        .attr("transform", finalPosition);
                    // New hosts fade in as the others glide; boxes and arrows
                    // only appear once everything has arrived, so they never
                    // sit somewhere their hosts haven't reached yet
                    const fadeIn = (selection, delay, duration) => selection
                        .style("opacity", 0)
                        .transition().delay(delay).duration(duration)
                        .style("opacity", 1)
                        .on("end", function () { d3.select(this).style("opacity", null); });
                    fadeIn(node.filter(d => !before.coords.has(d.name)), 0, ANIMATE_MS);
                    fadeIn(d3.select(boxRects.node() && boxRects.node().parentNode), ANIMATE_MS, 200);
                    fadeIn(d3.select(edgePaths.node() && edgePaths.node().parentNode), ANIMATE_MS, 200);
                }
                previous = {coords: geo.coords, top: geo.top};
                progressDone();

                if (view) {
                    svg.call(zoom.transform, view);
                    userMoved = true;
                } else {
                    // Zoom along with the gliding hosts, so the picture moves as one
                    fit(animate ? ANIMATE_MS : false);
                }
            };

            // --- Controls --------------------------------------------------------

            const controls = document.createElement("div");
            controls.className = "topologygraph-controls";

            // Subset picker: tick hosts without children to show only them
            // and everything above them
            const pickerButton = document.createElement("button");
            pickerButton.type = "button";
            pickerButton.textContent = "All hosts \u25be";
            pickerButton.className = "topologygraph-picker-button";
            pickerButton.title = "Show only some hosts and everything above them";
            const panel = document.createElement("div");
            panel.className = "topologygraph-picker";
            panel.hidden = true;
            const filter = document.createElement("input");
            filter.type = "search";
            filter.placeholder = "Filter hosts";
            const showAll = document.createElement("button");
            showAll.type = "button";
            showAll.textContent = "Show all";
            const panelHead = document.createElement("div");
            panelHead.className = "topologygraph-picker-head";
            panelHead.append(filter, showAll);
            const heading = text => {
                const h = document.createElement("div");
                h.className = "topologygraph-picker-heading";
                h.textContent = text;
                return h;
            };
            const hostHeading = heading("Hosts without children");
            const list = document.createElement("div");
            list.className = "topologygraph-picker-list";
            const lists = document.createElement("div");
            lists.className = "topologygraph-picker-lists";
            lists.append(hostHeading, list);
            // The data behind the current view, with why each host is (or
            // isn't) drawn, for comparing with Icinga or other inventories
            const explainLink = document.createElement("a");
            explainLink.className = "topologygraph-picker-explain";
            explainLink.textContent = "Explain this view as JSON";
            explainLink.title = "Which hosts are drawn and why, and which selected hosts are missing";
            explainLink.target = "_blank";
            explainLink.rel = "noopener";
            const updateExplainLink = () => {
                // Hosts from the page address that aren't in the graph are
                // dropped from the selection; those are the ones most worth
                // explaining, so keep them here
                const inList = name => [...list.querySelectorAll("input")].some(box => box.value === name);
                const hosts = new Set(selected.concat(urlState.hosts.filter(name => !inList(name))));
                const params = new URLSearchParams();
                hosts.forEach(name => params.append("host", name));
                graphedGroups.concat(ignoredGroups).forEach(name => params.append("hostgroup", name));
                const query = params.toString();
                explainLink.href = window.location.pathname + "/index/explain" + (query ? "?" + query : "");
            };
            panel.append(panelHead, lists, explainLink);

            const applySelection = () => {
                const parts = [];
                if (selected.length === 1) parts.push((fullData.nodes.find(n => n.name === selected[0]) || {label: selected[0]}).label);
                if (selected.length > 1) parts.push(selected.length + " hosts");
                pickerButton.textContent = (parts.length ? parts.join(", ") : "All hosts") + " \u25be";
                list.querySelectorAll("input").forEach(box => box.checked = selected.includes(box.value));
                updateUrl();
                updateExplainLink();
            };
            const choose = names => {
                selected = names;
                applySelection();
                draw(null);
            };
            const ticked = container => [...container.querySelectorAll("input:checked")].map(box => box.value);
            const checkboxRow = (value, label, filterText) => {
                const row = document.createElement("label");
                const box = document.createElement("input");
                box.type = "checkbox";
                box.value = value;
                row.append(box, " " + label);
                row.dataset.filter = filterText.toLowerCase();
                return row;
            };

            let pickerFor = null;
            const updatePicker = () => {
                const structure = structureOf(fullData);
                if (structure !== pickerFor) {
                    pickerFor = structure;
                    const hosts = hostsWithoutChildren(fullData);
                    list.replaceChildren(...hosts.map(n => checkboxRow(n.name, n.label, n.label + " " + n.name + " " + (n.kind || ""))));
                    pickerButton.hidden = !hosts.length;
                    filterList();
                }
                // Drop selected hosts that are gone (or now have children)
                const hostNames = new Set([...list.querySelectorAll("input")].map(box => box.value));
                selected = selected.filter(name => hostNames.has(name));
                applySelection();
            };
            const filterList = () => {
                const text = filter.value.trim().toLowerCase();
                lists.querySelectorAll("label").forEach(row => row.hidden = !!text && !row.dataset.filter.includes(text));
            };

            list.addEventListener("change", () => choose(ticked(list)));
            filter.addEventListener("input", filterList);
            showAll.addEventListener("click", () => choose([]));
            const closePanel = () => { panel.hidden = true; };
            pickerButton.addEventListener("click", event => {
                event.preventDefault();
                panel.hidden = !panel.hidden;
                if (!panel.hidden) filter.focus();
            });
            // Close when clicking elsewhere or pressing Escape
            const onOutsideClick = event => {
                if (!viewport.isConnected) {
                    document.removeEventListener("mousedown", onOutsideClick, true);
                    return;
                }
                if (!panel.hidden && !panel.contains(event.target) && event.target !== pickerButton) closePanel();
            };
            // Capture phase: the zoom behaviour stops mousedown on the diagram
            // from bubbling up to the document
            document.addEventListener("mousedown", onOutsideClick, true);
            panel.addEventListener("keydown", event => { if (event.key === "Escape") closePanel(); });

            // Host group picker: which host groups to graph, from those the
            // module settings offer. Changing them loads a new graph.
            const groupButton = document.createElement("button");
            groupButton.type = "button";
            groupButton.className = "topologygraph-hostgroup-button";
            groupButton.title = "Host groups to graph: their hosts, with their direct parents and children";
            groupButton.hidden = true;
            const groupPanel = document.createElement("div");
            groupPanel.className = "topologygraph-picker topologygraph-hostgroup-picker";
            groupPanel.hidden = true;
            const groupFilter = document.createElement("input");
            groupFilter.type = "search";
            groupFilter.placeholder = "Filter host groups";
            const groupDefault = document.createElement("button");
            groupDefault.type = "button";
            groupDefault.textContent = "Default";
            const groupHead = document.createElement("div");
            groupHead.className = "topologygraph-picker-head";
            groupHead.append(groupFilter, groupDefault);
            const groupList = document.createElement("div");
            groupList.className = "topologygraph-hostgroup-list";
            const groupLists = document.createElement("div");
            groupLists.className = "topologygraph-picker-lists";
            groupLists.append(heading("Host groups to graph"), groupList);
            groupPanel.append(groupHead, groupLists);

            let defaultGroup = null;
            const showGroups = groups => {
                groupList.querySelectorAll("input").forEach(box => box.checked = groups.includes(box.value));
                const label = name => (offeredGroups.find(g => g.name === name) || {label: name}).label;
                groupButton.textContent = (groups.length > 1 ? groups.length + " host groups" : label(groups[0] || "")) + " \u25be";
            };
            let groupsFor = null;
            const updateGroupPicker = () => {
                const key = JSON.stringify(offeredGroups);
                if (key !== groupsFor) {
                    groupsFor = key;
                    groupList.replaceChildren(...offeredGroups.map(g => checkboxRow(
                        g.name, g.label === g.name ? g.name : g.label + " (" + g.name + ")", g.label + " " + g.name
                    )));
                    filterGroups();
                }
                // Nothing to choose when only the default is offered
                groupButton.hidden = offeredGroups.length < 2;
                showGroups(graphedGroups);
            };
            const filterGroups = () => {
                const text = groupFilter.value.trim().toLowerCase();
                groupList.querySelectorAll("label").forEach(row => row.hidden = !!text && !row.dataset.filter.includes(text));
            };
            // Wait a moment after a tick, so ticking several groups loads once
            let groupTimer = null;
            const chooseGroups = groups => {
                // Only the default chosen: same as choosing nothing
                selectedGroups = groups.length === 1 && groups[0] === defaultGroup ? [] : groups;
                showGroups(groups.length ? groups : [defaultGroup]);
                updateUrl();
                clearTimeout(groupTimer);
                groupTimer = setTimeout(() => {
                    if (options.onHostGroups) options.onHostGroups(selectedGroups);
                }, 400);
            };
            groupList.addEventListener("change", () => chooseGroups(ticked(groupList)));
            groupFilter.addEventListener("input", filterGroups);
            groupDefault.addEventListener("click", () => chooseGroups([]));
            groupButton.addEventListener("click", event => {
                event.preventDefault();
                groupPanel.hidden = !groupPanel.hidden;
                if (!groupPanel.hidden) groupFilter.focus();
            });
            const onOutsideGroupClick = event => {
                if (!viewport.isConnected) {
                    document.removeEventListener("mousedown", onOutsideGroupClick, true);
                    return;
                }
                if (!groupPanel.hidden && !groupPanel.contains(event.target) && event.target !== groupButton) groupPanel.hidden = true;
            };
            document.addEventListener("mousedown", onOutsideGroupClick, true);
            groupPanel.addEventListener("keydown", event => { if (event.key === "Escape") groupPanel.hidden = true; });
            // Option: leave out services with notifications disabled
            const notifiedToggle = document.createElement("label");
            notifiedToggle.className = "topologygraph-toggle";
            notifiedToggle.title = "Leave out services with notifications disabled from the rings and counts";
            const notifiedBox = document.createElement("input");
            notifiedBox.type = "checkbox";
            notifiedBox.checked = notifiedOnly;
            notifiedBox.addEventListener("change", () => {
                notifiedOnly = notifiedBox.checked;
                updateUrl();
                if (viewMode !== "graph") renderProcess();
                else if (drawn) drawn.restyle();
            });
            notifiedToggle.append(notifiedBox, " Notified services only");

            // Option: fold synthetic hosts' members into them
            const collapseToggle = document.createElement("label");
            collapseToggle.className = "topologygraph-toggle topologygraph-collapse";
            collapseToggle.title = "Show synthetic hosts without their members, to save space";
            collapseToggle.hidden = true;
            const collapseBox = document.createElement("input");
            collapseBox.type = "checkbox";
            collapseBox.checked = collapsed;
            collapseBox.addEventListener("change", () => {
                collapsed = collapseBox.checked;
                updateUrl();
                draw(null);
            });
            collapseToggle.append(collapseBox, " Collapse members");

            // The host groups to link: names from the settings, and patterns
            // (* and ?) matched against the host groups the page offers
            let linkPatterns = [];
            const linkGroups = () => {
                const seen = new Set();
                const result = [];
                linkPatterns.forEach(pattern => {
                    const matches = /[*?]/.test(pattern)
                        ? offeredGroups.filter(g => globRegex(pattern).test(g.name))
                        : [offeredGroups.find(g => g.name === pattern) || {name: pattern, label: pattern}];
                    matches.forEach(g => {
                        if (!seen.has(g.name)) {
                            seen.add(g.name);
                            result.push(g);
                        }
                    });
                });
                return result;
            };
            function renderLinks() {
                const groups = linkGroups();
                linkBox.hidden = !groups.length;
                linkHead.textContent = "Quick links " + (linksFolded ? "\u25b8" : "\u25be");
                linkHead.title = linksFolded ? "Show the quick links" : "Hide the quick links";
                linkList.hidden = linksFolded;
                linkList.replaceChildren(...groups.map(g => {
                    const a = document.createElement("a");
                    const query = stateParams(new URLSearchParams(), Object.assign({hostgroups: [g.name]}, viewOptions())).toString();
                    a.href = window.location.pathname + (query ? "?" + query : "");
                    a.textContent = g.label;
                    a.title = g.name;
                    a.classList.toggle("topologygraph-links-current", graphedGroups.length === 1 && graphedGroups[0] === g.name);
                    return a;
                }));
            }

            // Option: drop the domain suffixes that several names share
            const shortToggle = document.createElement("label");
            shortToggle.className = "topologygraph-toggle topologygraph-short";
            shortToggle.title = "Leave out domain suffixes that several host names share (the hover text has the full name)";
            shortToggle.hidden = true;
            const shortBox = document.createElement("input");
            shortBox.type = "checkbox";
            shortBox.checked = shortOn;
            shortBox.addEventListener("change", () => {
                shortOn = shortBox.checked;
                updateUrl();
                draw(null);
            });
            shortToggle.append(shortBox, " Short names");

            // Option: the kind (vars.kind) in front of each name
            const kindToggle = document.createElement("label");
            kindToggle.className = "topologygraph-toggle topologygraph-kinds";
            kindToggle.title = "Show each host's kind (vars.kind) in front of its name";
            kindToggle.hidden = true;
            const kindBox = document.createElement("input");
            kindBox.type = "checkbox";
            kindBox.checked = showKinds;
            kindBox.addEventListener("change", () => {
                showKinds = kindBox.checked;
                updateUrl();
                draw(null);
            });
            kindToggle.append(kindBox, " Kinds");

            // Options: lanes by host group, and segments side by side with a
            // divider
            const regionToggle = (className, label, checked, onChange) => {
                const toggle = document.createElement("label");
                toggle.className = "topologygraph-toggle " + className;
                toggle.hidden = true;
                const box = document.createElement("input");
                box.type = "checkbox";
                box.checked = checked;
                box.addEventListener("change", () => {
                    onChange(box.checked);
                    updateUrl();
                    draw(null);
                });
                toggle.append(box, " " + label);
                return {toggle, box};
            };
            const laneToggle = regionToggle("topologygraph-lanes", "Lanes", lanesOn, on => { lanesOn = on; });
            const segmentToggle = regionToggle("topologygraph-segments", "Segments", segmentsOn, on => { segmentsOn = on; });
            const envToggle = regionToggle("topologygraph-environments", "Environments", envsOn, on => { envsOn = on; });
            const updateLaneToggle = () => {
                laneToggle.toggle.title = "Lanes by host group (" + lanePatterns.join(", ") + ")";
                segmentToggle.toggle.title = "Segments by host group side by side, with a divider: " + segments.join(", ");
                envToggle.toggle.title = "Split the graph top to bottom by environment: " + envPatterns.map(b => b.label).join(", ");
            };



            // --- Business processes: tiles and a tree ---------------------------

            // The same data as processes (see processModel), instead of the
            // graph: as tiles to drill down into, or as a tree to unfold
            const processEl = document.createElement("div");
            processEl.className = "topologygraph-process";
            processEl.hidden = true;
            const processBody = document.createElement("div");
            processBody.className = "topologygraph-process-body";
            processEl.append(processBody);
            viewport.append(processEl);
            let tilePath = []; // ids from a top-level process down to the one whose parts are the tiles
            const treeOpen = new Map(); // tree row (path of ids) -> unfolded, as the viewer left it
            let treeAll = null; // true / false after "Expand all" / "Collapse all"
            const TREE_ROWS = 2000; // rows drawn at most (a host shared by many processes repeats)

            const make = (tag, className, text) => {
                const e = document.createElement(tag);
                if (className) e.className = className;
                if (text !== undefined && text !== null) e.textContent = text;
                return e;
            };
            const processData = () => {
                const data = visibleData();
                const nodes = (data.nodes || []).map(n => Object.assign({}, n, {
                    label: (showKinds && n.kind ? n.kind + " / " : "") + (shortOn ? shortened.get(n.label) || n.label : n.label),
                    fullLabel: n.label
                }));
                return {nodes, model: processModel(nodes, data.links || [])};
            };
            const processTitle = item => [
                item.kind === "host" ? item.node.fullLabel : (item.name === "members" ? "the members" : "redundancy group " + item.name),
                item.text,
                item.downtime ? "in downtime (counts as healthy)" : item.handled ? "acknowledged" : null,
                item.operator ? item.operator.label + ": " + item.operator.title : null,
                item.kind === "host" ? servicesText(serviceSummary(item.node), notifiedOnly) : null
            ].filter(Boolean).join("\n");
            const stateChip = item => {
                const chip = make("span", "topologygraph-bp-state", item.text);
                chip.style.backgroundColor = PROCESS_COLOURS[item.state];
                chip.classList.toggle("topologygraph-bp-handled", !!(item.downtime || item.handled));
                return chip;
            };
            const processName = item => {
                if (item.kind !== "host" || !item.node.link) {
                    return make("span", "topologygraph-bp-name topologygraph-bp-group", item.label);
                }
                const a = make("a", "topologygraph-bp-name", item.label);
                a.href = item.node.link;
                a.title = processTitle(item);
                return a;
            };
            const operatorBadge = item => {
                if (!item.operator) return null;
                const badge = make("span", "topologygraph-bp-op", item.operator.label);
                badge.title = item.operator.title;
                return badge;
            };
            // A problem further down, worse than the item's own state
            const belowBadge = item => {
                if (PROCESS_SEVERITY[item.worstBelow] <= Math.max(PROCESS_SEVERITY[item.state], PROCESS_SEVERITY.pending)) return null;
                const badge = make("span", "topologygraph-bp-below", "\u25be " + item.worstBelow);
                badge.style.backgroundColor = PROCESS_COLOURS[item.worstBelow];
                badge.title = "Something it depends on is " + item.worstBelow.toUpperCase();
                return badge;
            };
            const servicesBadge = item => {
                if (item.kind !== "host") return null;
                const text = servicesShort(serviceSummary(item.node));
                if (!text) return null;
                const link = item.node.services_link;
                const badge = make(link ? "a" : "span", "topologygraph-bp-services", text);
                if (link) badge.href = link;
                badge.title = servicesText(serviceSummary(item.node), notifiedOnly);
                badge.classList.toggle("topologygraph-bp-services-problem", !/ OK$/.test(text));
                return badge;
            };
            // A host's dot with its service ring, as in the graph: one per
            // host object (see mergeSources), each opening its services
            const SVG_NS = "http://www.w3.org/2000/svg";
            const serviceDots = item => {
                if (item.kind !== "host") return null;
                const wrap = make("span", "topologygraph-bp-dots");
                (item.node.sources || [item.node]).forEach(host => {
                    const dot = make(host.services_link ? "a" : "span", "topologygraph-bp-dot");
                    if (host.services_link) dot.href = host.services_link;
                    dot.title = [host.name + ": " + stateName(host)
                        + (host.acknowledged ? ", acknowledged" : "") + (host.in_downtime ? ", in downtime" : ""),
                        servicesText(serviceSummary(host), notifiedOnly),
                        host.services_link ? "click: its services" : null].filter(Boolean).join("\n");
                    const icon = document.createElementNS(SVG_NS, "svg");
                    icon.setAttribute("width", "22");
                    icon.setAttribute("height", "22");
                    icon.setAttribute("viewBox", "-11 -11 22 22");
                    const ring = document.createElementNS(SVG_NS, "circle");
                    ring.setAttribute("class", "topologygraph-bp-ring");
                    ring.setAttribute("r", "8.5");
                    ring.setAttribute("fill", "none");
                    ring.setAttribute("stroke-width", "2");
                    const worst = ringState(host);
                    if (worst) {
                        ring.setAttribute("stroke", COLOURS[worst] || "none");
                        if (allHandled(host)) ring.setAttribute("stroke-dasharray", "2,2");
                        ring.setAttribute("stroke-opacity", String((allHandled(host) ? 0.6 : 1) * (host.in_downtime ? 0.6 : 1)));
                    } else {
                        ring.setAttribute("display", "none");
                    }
                    const circle = document.createElementNS(SVG_NS, "circle");
                    circle.setAttribute("class", "topologygraph-bp-circle");
                    circle.setAttribute("r", "5");
                    circle.setAttribute("fill", stateColor(host));
                    circle.setAttribute("fill-opacity", isHandled(host) || host.in_downtime ? "0.45" : "1");
                    if (!(item.node.member !== undefined ? item.node.member : item.node.synthetic)) {
                        // Outside the graphed host groups: dashed, as in the graph
                        circle.setAttribute("stroke", textColor);
                        circle.setAttribute("stroke-dasharray", "2,2");
                    }
                    icon.append(ring, circle);
                    dot.append(icon);
                    wrap.append(dot);
                });
                return wrap;
            };

            // Clicks on links are Icinga's; the rest of a tile or row is ours
            const onOwnClick = (element, action) => {
                element.addEventListener("click", event => {
                    if (event.target.closest("a")) return;
                    event.preventDefault();
                    action();
                });
                element.addEventListener("keydown", event => {
                    if (event.target !== element || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault();
                    action();
                });
            };

            const renderTiles = model => {
                let items = model.roots;
                const trail = [];
                for (const id of tilePath) {
                    const item = items.find(i => i.id === id);
                    if (!item || !item.partCount) break;
                    trail.push(item);
                    items = item.parts();
                }
                tilePath = trail.map(item => item.id);
                const go = depth => {
                    tilePath = tilePath.slice(0, depth);
                    renderProcess();
                    processEl.scrollTop = 0;
                };

                const crumbs = make("nav", "topologygraph-bp-crumbs");
                const crumb = (label, depth, current) => {
                    const c = make("span", "topologygraph-bp-crumb", label);
                    if (!current) {
                        c.tabIndex = 0;
                        c.setAttribute("role", "link");
                        onOwnClick(c, () => go(depth));
                    } else {
                        c.classList.add("topologygraph-bp-crumb-current");
                    }
                    return c;
                };
                crumbs.append(crumb("All processes", 0, !trail.length));
                trail.forEach((item, i) => crumbs.append(" › ", crumb(item.label, i + 1, i === trail.length - 1)));

                const parts = [crumbs];
                const current = trail[trail.length - 1];
                if (current) {
                    // The process whose parts are shown
                    const head = make("div", "topologygraph-bp-current");
                    head.append(...[stateChip(current), processName(current), operatorBadge(current), belowBadge(current), servicesBadge(current)].filter(Boolean));
                    parts.push(head);
                }
                const tiles = make("div", "topologygraph-bp-tiles");
                items.forEach(item => {
                    const tile = make("div", "topologygraph-bp-tile topologygraph-bp-" + item.state);
                    tile.dataset.id = item.id;
                    tile.style.setProperty("--bp-colour", PROCESS_COLOURS[item.state]);
                    tile.classList.toggle("topologygraph-bp-handled", !!(item.downtime || item.handled));
                    tile.title = processTitle(item);
                    const head = make("div", "topologygraph-bp-tile-head");
                    head.append(...[make("span", "topologygraph-bp-tile-state", item.text), belowBadge(item), operatorBadge(item)].filter(Boolean));
                    tile.append(head, processName(item));
                    if (item.partCount) {
                        // How its parts are doing, problems first
                        const counts = make("div", "topologygraph-bp-counts");
                        d3.rollups(item.parts(), v => v.length, p => p.state)
                            .sort((a, b) => d3.descending(PROCESS_SEVERITY[a[0]], PROCESS_SEVERITY[b[0]]))
                            .forEach(([state, count]) => {
                                const c = make("span", "topologygraph-bp-count", String(count));
                                c.style.backgroundColor = PROCESS_COLOURS[state];
                                c.title = count + " " + state;
                                counts.append(c);
                            });
                        tile.append(counts);
                        tile.classList.add("topologygraph-bp-drill");
                        tile.tabIndex = 0;
                        onOwnClick(tile, () => {
                            tilePath = trail.map(t => t.id).concat(item.id);
                            renderProcess();
                            processEl.scrollTop = 0;
                        });
                    }
                    const services = servicesBadge(item);
                    if (services) tile.append(services);
                    tiles.append(tile);
                });
                parts.push(tiles);
                return parts;
            };

            const renderTree = model => {
                const tools = make("div", "topologygraph-bp-tools");
                [["Expand all", true], ["Collapse all", false]].forEach(([label, open]) => {
                    const button = make("button", null, label);
                    button.type = "button";
                    button.addEventListener("click", () => {
                        treeAll = open;
                        treeOpen.clear();
                        renderProcess();
                    });
                    tools.append(button);
                });
                let rows = 0, cut = false;
                // Unfolded at first, all of it
                const isOpen = key => treeOpen.has(key) ? treeOpen.get(key) : treeAll !== null ? treeAll : true;
                // In the order of the segments, as the graph has them left to
                // right (red at the top, green at the bottom), then problems
                // first; parts in no segment last. A part grouping several
                // hosts goes with its leftmost.
                const rankOfItem = item => {
                    if (item.kind === "host") {
                        const rank = rankOf(item.node);
                        return rank < 0 ? Infinity : rank;
                    }
                    return Math.min(...item.parts().map(rankOfItem));
                };
                const inSegmentOrder = items => items
                    .map((item, i) => ({item, i, rank: rankOfItem(item)}))
                    .sort((a, b) => d3.ascending(a.rank, b.rank) || a.i - b.i)
                    .map(x => x.item);
                // The segment's colour, as the graph tints it: hosts, and
                // parts whose hosts are all in one segment
                const tintOf = item => {
                    const ranks = item.kind === "host" ? [rankOfItem(item)] : item.parts().map(rankOfItem);
                    if (!ranks.length || ranks.some(r => r !== ranks[0]) || ranks[0] === Infinity) return null;
                    const name = segments[ranks[0]];
                    const colour = SEGMENT_TINTS[String(name).toLowerCase()];
                    return colour ? {name, colour} : null;
                };
                const list = (items, prefix) => {
                    const ul = make("ul", "topologygraph-bp-tree");
                    for (const item of inSegmentOrder(items)) {
                        if (rows >= TREE_ROWS) {
                            cut = true;
                            break;
                        }
                        rows++;
                        const key = prefix + "/" + item.id;
                        const open = !!item.partCount && isOpen(key);
                        const li = make("li");
                        const row = make("div", "topologygraph-bp-row");
                        row.dataset.id = item.id;
                        const tint = tintOf(item);
                        if (tint) {
                            row.classList.add("topologygraph-bp-tinted");
                            row.dataset.segment = tint.name;
                            row.style.setProperty("--bp-tint", tint.colour);
                            row.style.setProperty("--bp-tint-bg", d3.color(tint.colour).copy({opacity: 0.12}).formatRgb());
                            row.title = "segment: " + tint.name;
                        }
                        const toggle = make("span", "topologygraph-bp-toggle", item.partCount ? (open ? "▾" : "▸") : "");
                        row.append(...[toggle, stateChip(item), processName(item), serviceDots(item), operatorBadge(item), belowBadge(item),
                            servicesBadge(item)].filter(Boolean));
                        if (item.partCount) {
                            row.classList.add("topologygraph-bp-foldable");
                            row.tabIndex = 0;
                            row.setAttribute("aria-expanded", String(open));
                            onOwnClick(row, () => {
                                treeOpen.set(key, !open);
                                renderProcess();
                            });
                        }
                        li.append(row);
                        if (open) li.append(list(item.parts(), key));
                        ul.append(li);
                    }
                    return ul;
                };
                const tree = list(model.roots, "");
                const parts = [tools, tree];
                if (cut) parts.push(make("p", "topologygraph-bp-cut", `Only the first ${TREE_ROWS} rows are shown; fold some up, or pick fewer hosts.`));
                return parts;
            };

            const renderProcess = () => {
                if (viewMode === "graph" || !hasData) return;
                const {nodes, model} = processData();
                emptyMessage.hidden = true;
                progressDone();
                if (!nodes.length) {
                    processBody.replaceChildren(make("p", "topologygraph-bp-empty", graphedGroups.length > 1
                        ? `No hosts found in the host groups ${graphedGroups.join(", ")}.`
                        : `No hosts found in the "${graphedGroups[0] || ""}" host group.`));
                    return;
                }
                const scroll = processEl.scrollTop;
                processBody.replaceChildren(...(viewMode === "tiles" ? renderTiles(model) : renderTree(model)));
                processEl.scrollTop = scroll;
            };

            // Graph | Tiles | Tree
            const viewSwitch = make("span", "topologygraph-view-switch");
            viewSwitch.setAttribute("role", "group");
            viewSwitch.setAttribute("aria-label", "View");
            const viewButtons = [
                ["graph", "Graph", "The dependency graph"],
                ["tiles", "Tiles", "Business processes as tiles: each host with what it depends on; click a tile for its parts"],
                ["tree", "Tree", "Business processes as a tree: each host with what it depends on, unfolded where there are problems"]
            ].map(([mode, label, title]) => {
                const button = make("button", "topologygraph-view-" + mode, label);
                button.type = "button";
                button.title = title;
                button.addEventListener("click", event => {
                    event.preventDefault();
                    setView(mode);
                });
                viewSwitch.append(button);
                return [mode, button];
            });
            const applyViewMode = () => {
                const process = viewMode !== "graph";
                viewport.classList.toggle("topologygraph-mode-process", process);
                processEl.hidden = !process;
                viewButtons.forEach(([mode, button]) => button.setAttribute("aria-pressed", String(mode === viewMode)));
                // The quick links sit above the processes instead of over them
                if (process) processEl.prepend(linkBox);
                else viewport.append(linkBox);
            };
            const setView = mode => {
                if (mode === viewMode) return;
                viewMode = mode;
                applyViewMode();
                updateUrl();
                if (mode === "graph") draw(null);
                else {
                    drawn = null;
                    renderProcess();
                }
            };

            controls.append(viewSwitch, notifiedToggle, collapseToggle, shortToggle, kindToggle, envToggle.toggle, laneToggle.toggle, segmentToggle.toggle,
                groupButton, pickerButton);
            viewport.append(panel, groupPanel);

            // Quick links to the host groups listed in the settings, top left: each
            // opens the graph of that host group with the options ticked here
            // (no host or host group selection). Folded away with its heading,
            // remembered per browser.
            const linkBox = document.createElement("div");
            linkBox.className = "topologygraph-links";
            linkBox.hidden = true;
            const linkHead = document.createElement("button");
            linkHead.type = "button";
            linkHead.className = "topologygraph-links-head";
            const linkList = document.createElement("div");
            linkList.className = "topologygraph-links-list";
            linkBox.append(linkHead, linkList);
            viewport.append(linkBox);
            const FOLDED_KEY = "topologygraph.linksFolded";
            let linksFolded = false;
            try { linksFolded = window.localStorage.getItem(FOLDED_KEY) === "1"; } catch (e) { /* no storage */ }
            linkHead.addEventListener("click", event => {
                event.preventDefault();
                linksFolded = !linksFolded;
                try { window.localStorage.setItem(FOLDED_KEY, linksFolded ? "1" : "0"); } catch (e) { /* no storage */ }
                renderLinks();
                // The room on the left changed: lay out again unless the
                // viewer has moved the diagram
                if (viewMode === "graph" && !userMoved) draw(null);
            });

            const isFullscreen = () =>
                (document.fullscreenElement || document.webkitFullscreenElement) === viewport;
            const canFullscreen = !!(viewport.requestFullscreen || viewport.webkitRequestFullscreen);
            const toggleFullscreen = () => {
                if (isFullscreen()) {
                    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
                } else {
                    (viewport.requestFullscreen || viewport.webkitRequestFullscreen).call(viewport);
                }
            };

            let fullscreenButton = null;
            [
                ["+", "Zoom in", () => svg.transition().duration(200).call(zoom.scaleBy, 1.4)],
                ["\u2212", "Zoom out", () => svg.transition().duration(200).call(zoom.scaleBy, 1 / 1.4)],
                ["Fit", "Fit the whole diagram", () => fit(true)],
                ["Width", "Fill 90% of the window's width, keeping the middle of the view (drag up and down for the rest)", fitWidth],
                ["Height", "Fill 90% of the window's height, keeping the middle of the view (drag sideways for the rest)", fitHeight],
                ["1:1", "Show at 100%", () => {
                    const t = d3.zoomTransform(svg.node());
                    svg.transition().duration(250).call(zoom.scaleBy, 1 / t.k);
                }],
                canFullscreen ? ["Full screen", "Toggle full screen (Esc to leave)", toggleFullscreen] : null
            ].filter(Boolean).forEach(([label, title, action]) => {
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = label;
                button.title = title;
                if (action !== toggleFullscreen) button.className = "topologygraph-zoom";
                button.addEventListener("click", event => {
                    event.preventDefault();
                    if (action !== toggleFullscreen) userMoved = true;
                    action();
                });
                controls.append(button);
                if (action === toggleFullscreen) fullscreenButton = button;
            });
            viewport.append(controls);

            const hint = document.createElement("div");
            hint.className = "topologygraph-hint";
            const status = document.createElement("span");
            status.className = "topologygraph-status";
            const groupNote = document.createElement("span");
            groupNote.className = "topologygraph-note";
            const segmentNote = document.createElement("span");
            segmentNote.className = "topologygraph-note topologygraph-segment-note";
            const zoomHint = document.createElement("span");
            zoomHint.className = "topologygraph-zoom-hint";
            zoomHint.textContent = "Scroll: zoom \u00b7 Drag: move";
            hint.append(segmentNote, groupNote, status, zoomHint);

            // Legend for the colours, bottom left
            const legend = document.createElement("div");
            legend.className = "topologygraph-legend";
            const swatch = (fill, opts = {}) => {
                const ns = "http://www.w3.org/2000/svg";
                const icon = document.createElementNS(ns, "svg");
                icon.setAttribute("width", "20");
                icon.setAttribute("height", "12");
                icon.setAttribute("viewBox", "-10 -6 20 12");
                if (opts.ring) {
                    const ring = document.createElementNS(ns, "circle");
                    ring.setAttribute("r", "5");
                    ring.setAttribute("fill", "none");
                    ring.setAttribute("stroke", opts.ring);
                    ring.setAttribute("stroke-width", "1.5");
                    icon.append(ring);
                }
                const dot = document.createElementNS(ns, "circle");
                dot.setAttribute("r", opts.ring ? "2.5" : "4");
                dot.setAttribute("fill", fill);
                if (opts.faded) dot.setAttribute("fill-opacity", "0.45");
                icon.append(dot);
                return icon;
            };
            // A short arrow, for the two kinds of dependency
            const arrowSwatch = colour => {
                const ns = "http://www.w3.org/2000/svg";
                const icon = document.createElementNS(ns, "svg");
                icon.setAttribute("width", "20");
                icon.setAttribute("height", "12");
                icon.setAttribute("viewBox", "-10 -6 20 12");
                const line = document.createElementNS(ns, "path");
                line.setAttribute("d", "M-9,0H6");
                line.setAttribute("stroke", colour);
                line.setAttribute("stroke-width", "1.6");
                const head = document.createElementNS(ns, "path");
                head.setAttribute("d", "M9,0L4,-3.5L4,3.5Z");
                head.setAttribute("fill", colour);
                icon.append(line, head);
                return icon;
            };
            // A dotted line ending in a diamond, for a synthetic host's members
            const memberSwatch = () => {
                const ns = "http://www.w3.org/2000/svg";
                const icon = document.createElementNS(ns, "svg");
                icon.setAttribute("width", "20");
                icon.setAttribute("height", "12");
                icon.setAttribute("viewBox", "-10 -6 20 12");
                const line = document.createElementNS(ns, "path");
                line.setAttribute("d", "M-2,0H9");
                line.setAttribute("stroke", COLOURS.edge);
                line.setAttribute("stroke-width", "1.4");
                line.setAttribute("stroke-dasharray", "1.5,3");
                line.setAttribute("stroke-linecap", "round");
                const diamond = document.createElementNS(ns, "path");
                diamond.setAttribute("d", "M-9,0L-5.5,-3L-2,0L-5.5,3Z");
                diamond.setAttribute("fill", "none");
                diamond.setAttribute("stroke", COLOURS.edge);
                icon.append(line, diamond);
                return icon;
            };
            [
                [swatch(COLOURS.up), "up"],
                [swatch(COLOURS.down), "down"],
                [swatch(COLOURS.unreachable), "unreachable"],
                [swatch(COLOURS.down, {faded: true}), "ack / downtime"],
                [swatch(COLOURS.pending), "pending"],
                [swatch(COLOURS.up, {ring: COLOURS.warning}), "service problem"],
                [arrowSwatch(COLOURS.edge), "in group"],
                [arrowSwatch(COLOURS.edgeOutside), "other hosts"]
            ].forEach(([icon, text]) => {
                const item = document.createElement("span");
                item.append(icon, text);
                legend.append(item);
            });
            // Dashed, forking off a circle: any one of these parents will do
            const forkSwatch = () => {
                const ns = "http://www.w3.org/2000/svg";
                const icon = document.createElementNS(ns, "svg");
                icon.setAttribute("width", "20");
                icon.setAttribute("height", "12");
                icon.setAttribute("viewBox", "-10 -6 20 12");
                const line = document.createElementNS(ns, "path");
                line.setAttribute("d", "M-4,0L6,-4M-4,0L6,4");
                line.setAttribute("stroke", COLOURS.edge);
                line.setAttribute("stroke-width", "1.4");
                line.setAttribute("stroke-dasharray", "3,2");
                line.setAttribute("fill", "none");
                const circle = document.createElementNS(ns, "circle");
                circle.setAttribute("cx", "-6.5");
                circle.setAttribute("r", "2.5");
                circle.setAttribute("fill", "none");
                circle.setAttribute("stroke", COLOURS.edge);
                icon.append(line, circle);
                return icon;
            };
            const redundancyLegend = document.createElement("span");
            redundancyLegend.className = "topologygraph-legend-redundancy";
            redundancyLegend.append(forkSwatch(), "any one parent");
            redundancyLegend.hidden = true;
            const memberLegend = document.createElement("span");
            memberLegend.className = "topologygraph-legend-members";
            memberLegend.title = "Dotted, amber while some members are down but enough are up, red when too few are up";
            memberLegend.append(memberSwatch(), "members");
            memberLegend.hidden = true;
            legend.append(memberLegend, redundancyLegend);
            // "in groups" when several are graphed
            const withinLegend = [...legend.childNodes].find(item => item.textContent === "in group").lastChild;
            // Legend on the left, hint on the right, in one bar along the bottom
            const footer = document.createElement("div");
            footer.className = "topologygraph-footer";
            footer.append(legend, hint);
            viewport.append(footer);

            // --- Sizing ----------------------------------------------------------

            container.replaceChildren(viewport);

            const scroller = () => {
                for (let el = viewport.parentElement; el && el !== document.body; el = el.parentElement) {
                    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el;
                }
                return document.scrollingElement || document.documentElement;
            };
            // Fill the window from the viewport's top edge down to the bottom, and
            // reach into the padding of the surrounding page so the graph runs
            // edge to edge (upwards only if nothing sits above it)
            const sizeToWindow = () => {
                const style = viewport.style;
                if (isFullscreen()) {
                    style.margin = "0";
                    style.width = "100vw";
                    style.height = "100vh";
                    return;
                }
                const outer = scroller();
                let left = 0, right = 0, top = 0, bottom = 0, nothingAbove = !viewport.previousElementSibling;
                for (let el = viewport.parentElement; el && el !== outer && el !== document.body; el = el.parentElement) {
                    const cs = getComputedStyle(el);
                    left += parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth);
                    right += parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth);
                    bottom += parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth);
                    if (nothingAbove) top += parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth);
                    if (el.previousElementSibling) nothingAbove = false;
                }
                style.margin = `${-top}px ${-right}px ${-bottom}px ${-left}px`;
                style.width = `calc(100% + ${left + right}px)`;
                style.height = Math.max(200, window.innerHeight - viewport.getBoundingClientRect().top) + "px";
                // If the page would still scroll, take that much off
                const excess = outer.scrollHeight - outer.clientHeight;
                if (excess > 0) style.height = Math.max(200, viewport.clientHeight - excess) + "px";
            };

            // Re-lay out (and refit) after the viewport settles at a new size,
            // unless the user has zoomed or panned
            let relayoutTimer = null;
            const sizeChanged = () => Math.abs(viewport.clientWidth - laidOutFor.width) > 20
                || Math.abs(viewport.clientHeight - laidOutFor.height) > 20;
            const relayoutSoon = force => {
                clearTimeout(relayoutTimer);
                relayoutTimer = setTimeout(() => {
                    if (!viewport.isConnected) return;
                    // Check again when it comes due: the drawing may already be
                    // laid out for this size (e.g. the first one, made after the
                    // viewport's initial resize notice but before this timer)
                    if (!force && (userMoved || !sizeChanged())) return;
                    draw(null);
                }, 200);
            };
            if (window.ResizeObserver) {
                new ResizeObserver(() => {
                    if (sizeChanged()) relayoutSoon(false);
                }).observe(viewport);
            }

            const onWindowResize = () => {
                // Icinga replaces the diagram on refresh; drop listeners of old ones
                if (!viewport.isConnected) {
                    window.removeEventListener("resize", onWindowResize);
                    return;
                }
                sizeToWindow();
            };
            window.addEventListener("resize", onWindowResize);
            const onFullscreenChange = () => {
                if (!viewport.isConnected) {
                    document.removeEventListener("fullscreenchange", onFullscreenChange);
                    document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
                    return;
                }
                sizeToWindow();
                if (fullscreenButton) fullscreenButton.textContent = isFullscreen() ? "Exit full screen" : "Full screen";
                relayoutSoon(true);
            };
            document.addEventListener("fullscreenchange", onFullscreenChange);
            document.addEventListener("webkitfullscreenchange", onFullscreenChange);

            applyViewMode();
            sizeToWindow();

            return {
                isConnected: () => viewport.isConnected,
                progress,
                progressFailed,
                setStatus: text => { status.textContent = text ? text + " \u00b7 " : ""; },
                // New data: recolour in place if the shown hosts and dependencies
                // are unchanged, else re-lay out (keeping the user's view,
                // unless other host groups were chosen: reset)
                setData: (data, reset) => {
                    // Host objects of one real host share a row
                    fullData = mergeSources({nodes: data.nodes || [], links: data.links || []});
                    hasData = true;
                    if (reset) userMoved = false;
                    // Older servers sent one host group, and nothing to choose from
                    graphedGroups = data.hostgroups || [data.hostgroup || "synthetic"];
                    defaultGroup = data.hostgroup_default || graphedGroups[0];
                    offeredGroups = data.hostgroups_offered || graphedGroups.map(name => ({name, label: name}));
                    const ignored = ignoredGroups = data.hostgroups_ignored || [];
                    if (ignored.length) {
                        // Drop them from the address, as for unknown hosts
                        selectedGroups = selectedGroups.filter(name => !ignored.includes(name));
                        updateUrl();
                    }
                    groupNote.textContent = ignored.length
                        ? "Not offered in the module settings: " + ignored.join(", ") + " \u00b7 "
                        : "";
                    // Only offered when there is something to collapse
                    collapseToggle.hidden = !fullData.nodes.some(n => n.aggregate);
                    // Kinds and lanes only when there is something to show
                    lanePatterns = (data.lanes || []).map(String).filter(Boolean);
                    laneOther = data.lane_other === "separate" ? "separate" : "shared";
                    envPatterns = (data.environments || []).map(entry => {
                        const patterns = String(entry).split("+").map(p => p.trim()).filter(Boolean);
                        return {patterns, label: patterns.join(" + ")};
                    }).filter(band => band.patterns.length);
                    segments = (data.segments || []).map(String).filter(Boolean);
                    kindToggle.hidden = !fullData.nodes.some(n => n.kind);
                    // Short names from every host known, so they don't change
                    // with the subset shown
                    shortened = shortNames(fullData.nodes.map(n => n.label));
                    shortToggle.hidden = ![...shortened].some(([full, short]) => full !== short);
                    laneToggle.toggle.hidden = laneKeys(fullData).size < 2;
                    segmentToggle.toggle.hidden = new Set(fullData.nodes.map(rankOf).filter(r => r >= 0)).size < 2;
                    // Offered when the hosts fall into two environments or more
                    envToggle.toggle.hidden = !envPatterns.length || new Set(fullData.nodes.map(n => envOf(n).key)).size < 2;
                    updateLaneToggle();
                    withinLegend.textContent = graphedGroups.length > 1 ? "in groups" : "in group";
                    linkPatterns = (data.hostgroup_links || []).map(String).filter(Boolean);
                    updateGroupPicker();
                    updatePicker();
                    if (viewMode !== "graph") {
                        drawn = null; // drawn afresh when switching back
                        renderProcess();
                        return;
                    }
                    const visible = visibleData();
                    if (!reset && drawn && structureOf(visible) === drawn.structure) {
                        drawn.update(visible);
                    } else {
                        draw(drawn && userMoved ? d3.zoomTransform(svg.node()) : null);
                    }
                }
            };
        }
    };

    Icinga.availableModules.topologygraph = Topologygraph;

}(Icinga));
