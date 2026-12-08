# Topology Graph for Icinga Web 2

`topologygraph` is an Icinga Web 2 module that draws a **parent/child topology graph of the hosts in one or more host
groups** (`synthetic` by default, others chosen on the page), with their state, their service problems and live updates.

It started as a fork of [sol1/icinga-clustergraph](https://github.com/sol1/icinga-clustergraph), which draws the
Icinga 2 cluster: zones, the endpoints in each zone, and which zone reports to which parent. This fork reused that
module's settings page and API plumbing, then replaced what it draws. It was renamed from `clustergraph` to
`topologygraph` so the two can't be confused and can be installed side by side. See
[Upgrading from clustergraph](#upgrading-from-clustergraph).

## How the module was repurposed

The upstream module asks the Icinga 2 API for zones and endpoints and draws them as a tree. This fork swaps both ends:

- **Data:** `IndexController::dataAction()` asks the API for hosts, `Dependency` objects and services instead of
  zones. It returns every host in the chosen host groups, plus any direct parent or child of one that is outside
  the group, and the parent → child links between all of these, including between two hosts outside the group. Only host-to-host dependencies are used; service
  dependencies are ignored.
- **Drawing:** `public/js/module.js` replaces the zone tree with a layered dependency graph built with D3, described
  below.
- **Permissions:** the API user needs `objects/query/Host`, `objects/query/HostGroup`, `objects/query/Dependency`
  and `objects/query/Service` instead of the zone and endpoint permissions.

The settings page and the API connection work as they did upstream, with three new settings: the default host
group, the host groups offered on the page, and the refresh interval.

## What the graph shows

- **Layout:** parents are on the right and children on the left. Each arrow points from a child up to its parent, the way
  parents are configured and data usually flows.
- **Levels:** a host's level is its distance from the hosts without children on the left: those are level 0, and a
  parent sits one level past its deepest child. Each level is one column, so parents with the same level, and in
  particular parents of the same children, always share a column, and every arrow points right. Hosts with the same
  `vars.kind` line up: a host moves right into the rightmost column its kind is in, as far as that stays left of
  all its parents, and within its segment. A project nothing depends on then sits with the other projects instead
  of with the endpoints, while amber and green projects stay on their own sides.
- **Rightmost column:** the hosts at the highest level (they never have parents) form the rightmost column. Hosts
  there that are parents of exactly the same children are drawn together in one rounded box with a single exit
  point for their arrows, and the column is wrapped into several side-by-side sub-columns, so a long list of checks
  doesn't make the graph very tall. Hosts without parents at a lower level are boxed with the hosts in their
  column that have the same children.
- **Boxes further left:** hosts that have the same parents and the same children as each other, at least two of
  them, are also drawn together in a box. The box then has one arrow to each parent and each child has one arrow
  to the box, instead of an arrow per host, so a farm of identical web or app servers reads as one step in the
  chain. An arrow from a box turns red (or purple) when every host in it is down, and is dashed in that colour
  while only some are, so one worker down in a pool doesn't look like the whole pool failing.
- **Colours:** dots and names show host state: green for up, red for down, purple for unreachable (down only
  because a parent is down), blue for pending, grey for unknown. Problems that are acknowledged or in downtime are
  faded, and so is every host in a downtime, even when it is up (its dot, its service ring and its name), the way
  Icinga Web shows downtimes.
- **Arrows:** blue between hosts of the graphed groups, gray when a host outside them is at either end (a dependency
  that ties other hosts into the graph). Both are drawn at the same width, opacity and lightness. An arrow from a host that is down or unreachable takes that host's colour
  either way.
- **Redundancy groups:** dependencies with Icinga's `redundancy_group` mean the child needs any one parent of the
  group, not all of them. Each of those parents gets its own dashed arrow, and the arrows fork off a small hollow
  circle next to the child, so a pair of symmetric services in two data centres reads as "either one". A parent
  without a redundancy group keeps a plain arrow: it is required. The colours show how much redundancy is left:
  an arrow to a parent that is down is amber while another parent of the group is available, and red when none is.
  A parent that is down but in a downtime counts as available (its own arrow is amber), as the aggregator counts
  such members. The
  hover text lists each group, for example `redundancy group svc: 1 of 2 parents up (down: svc-dc1)`. Alternative
  parents are never boxed together, so each keeps its own arrow.
- **Synthetic hosts with members:** synthetic hosts are read the way
  [python-icinga2-aggregator](https://github.com/gunther788/python-icinga2-aggregator) reads them: a host with
  `vars.synthetic.members` (and/or `vars.synthetic.member_groups`, whose hosts are added) aggregates those
  members, in the mode set by `vars.synthetic.mode`. Its members meet it on a dotted line ending in a hollow
  diamond, with no arrowhead, so membership doesn't read as a dependency. Members are drawn whether or not they
  are also parents: the line comes from the variables, and replaces the dependency arrow if there is one. A badge
  left of the host's name shows how many members it needs out of all of them, and how many are healthy, for
  example `2 of 3 · 2 up`:

  | `vars.synthetic.mode` | Members needed |
  |---|---|
  | `any` | 1 |
  | `all` (or not set) | all of them |
  | `quorum` | `vars.synthetic.quorum`: a count, or a percentage such as `"66%"` (rounded up); by default a majority |
  | a number, e.g. `"2"` | that many (at most all) |

  **Members checked from several zones:** host objects with the same `vars.real_host` (a host without it stands
  for itself) are the *sources* of one member, e.g. `acme` from its home zone and `acme-stag` and `acme-cloud`
  with `vars.real_host = "acme"`. Listing any of them adds the member once, with all its sources: every source is
  drawn with a membership line, but counts are per real host. `vars.synthetic.sources` decides how a member's
  sources combine: `best` (default: up if any source is up), `worst`, `majority`, or `home` (the object with
  `vars.home = true`, else the one named like the real host; `best` while it has no result).

  **One row per real host:** host objects with the same `vars.real_host` share one row, under the name of the
  object named like the real host (else the first by name), anywhere in the graph, not only as members. Each of the
  other objects gets a dot of its own next to the name, with its own state colour, service ring and hover text, so
  `acme`, `acme-stag` and `acme-cloud` take one row with three dots. Their dependencies move to that row; the host's
  hover text lists every object and its state.

  The counts come from the aggregator itself when it has written its result: the performance data
  `healthy=<n>;;<required>:;0;<total>` of the synthetic host's `health` service. The hover text then also shows
  the aggregator's result line. Without it, the counts are worked out here from the sources' host states by the
  same rules, including members that aren't drawn.

  The line and the badge are neutral while every member is OK, amber while some aren't but enough are healthy, and
  red when too few are. As in the aggregator, a member that is down but in a downtime counts as healthy (planned
  work) but not as OK, so it makes the line amber, not red. Sources rank as the aggregator ranks them: up, then
  down in a downtime, then down. Hover over the host to see which members are down or in a downtime.

  Members don't need to be parents, and usually shouldn't be. Each Icinga `Dependency` counts on its own, so
  with every member as a parent, one member down makes the synthetic host unreachable, and its notifications are
  suppressed while quorum still holds, and again when quorum is lost. Hosts depending on the synthetic host can
  be treated as unreachable too. Keep `parents` for what the synthetic host really depends on, or put the
  member dependencies in one `redundancy_group`.

  To save space, tick **Collapse members** (kept in the page address as `members=collapsed`). Members whose only
  children are synthetic hosts they belong to are then left out, and the synthetic host takes over their parents:
  `dc2_worker_xray2` then points straight at `dc2_master_xray2`. The badge still shows the margin, and the hover
  text lists the collapsed members. A member with other children stays, so no dependency is hidden. The option
  only appears when the graph has synthetic hosts.
- **Short names:** domain suffixes that several host names share are left out of the names drawn, e.g.
  `fca-nightly.alfadmz1.test.swsnet.ch` becomes `fca-nightly.alfadmz1`. They are found automatically: a suffix of at
  least two parts (`test.swsnet.ch`, not `ch`) that at least two hosts share, the most widely shared first. A suffix is
  only left out if every shortened name stays unique, so the part that tells hosts apart (`alfadmz1`, `alfa2`) stays.
  The hover text has the full name. **Short names** in the controls (on by default; `names=full` in the address when
  unticked) switches it off; it only appears when there is something to shorten.
- **Kinds:** a host's `vars.kind` (e.g. `instance`, `ext`, `endpoint`, `project`, `worker`, `gateway`) is shown in
  its hover text and matched by the host checklist's filter. Tick **Kinds** (kept in the address as `kind=show`)
  to show it in front of each name, in gray: `endpoint / fca-nightly.alfadmz1.test.swsnet.ch`. Off by default; the
  option only appears when some host has a kind.
- **Environments:** tick **Environments** (kept in the address as `envs=on`; off by default) to split the graph top
  to bottom by the host groups in the **Environments** setting (default `prod + preprod, stag, nightly + dev + test,
  lab`, in that order; wildcards work). Commas separate the bands; host groups joined with `+` share one band, for
  environments that overlap, labelled e.g. "prod + preprod". Each environment is drawn in its own outlined band, like the whole graph: its own
  lanes, segments, dividers and tints, just smaller. All environments use the same columns, so a host type sits in
  the same column everywhere, and dependencies between environments are drawn as arrows between the bands. The
  segments line up too: the dividers are worked out from all hosts and drawn at the same place in every band, and the
  tints fill each band from its left end to its right end. A host
  in several environment groups goes into the first; hosts in none go into "other" at the bottom. The checkbox only
  appears when the hosts drawn fall into two environments or more.
- **Business process views:** **Graph | Tiles | Tree** (top right; kept in the address as `view=tiles` or
  `view=tree`) shows the same hosts and dependencies the way the Business Process module does: each host is a
  process whose parts are what it depends on. Plain dependencies need all their parents (**AND**), the alternatives of
  a redundancy group need one (**OR**), and a synthetic host's members need its mode (**AND**, **OR**, or **MIN n**
  for a quorum); a host with parts of several kinds gets a part per redundancy group and one for its members. The
  top-level processes are the hosts nothing depends on, problems first. Each shows its own state (a synthetic host
  that is up but missing members: degraded or failed), and a marker such as "▾ critical" when something it depends
  on is worse. **Tiles** show one level at a time: click a tile beside its name to open its parts (the name opens
  the host, as in the graph), and the trail above to go back. **Tree** shows them nested and all unfolded (click a row to fold or
  unfold it, or **Collapse all**), in the order of the segments as the graph has them left to right (red at the top,
  green at the bottom; parts in no segment last), problems first within a segment, and each row given a light tint of its
  segment's colour (a part grouping hosts of several segments: none). Each host in the tree also has its dot and
  service ring as in the graph (one per host object; click it for the host's services), next to its service counts. The host group, host selection, short names, kinds,
  collapsed members and notified-services options apply here too.
- **Lanes and segments:** two settings group the graph so similar hosts sit together.
  - **Lanes** (default `dc1, dc2`): host groups that split the graph into horizontal bands, drawn as dotted
    outlines with the group's name. A host in one of them goes into its lane. Hosts in several of them and hosts in
    none share one lane in the middle (`dc1 + dc2`, between the dc1 and dc2 lanes; "shared" with more than two
    lanes). With **Hosts in no lane** set to *In a lane of their own*, each combination gets a lane between its
    groups' instead, and hosts in none a lane "other" at the bottom. Each lane is laid out on its own, with the same
    columns in every lane, so the dc1 and dc2 copies of a host line up; arrows between lanes cross the borders.
    Wildcards work, e.g. `cluster-*` makes a lane per matching group.
  - **Segments** (default `red, amber, green, blue`, e.g. internet-facing, DMZ, internal, management): host groups
    from left to right, like lanes but side by side; wildcards work. A host in several of them counts in the
    leftmost. Hosts of a later segment are placed right of every host of an earlier one, with a dashed divider and
    the segments' names between them.
    Hosts of the later segment (and their parents) may move a level right for that; if a host of an earlier segment
    depends on one of a later segment, directly or through hosts in no segment, they can't be kept apart, and no
    divider is drawn. The bottom bar then names the dependency, e.g. `Segments not drawn: dc2_worker (green)
    depends on fca-nightly.alfa2 (amber)`, and the browser console lists all of them.

    Segments named `red`, `amber`, `green` or `blue` get a light tint of that colour between the dividers, within
    the lanes' outlines (or one band around the drawing without lanes), never on the page itself. The outer ends of
    the tints stop at the segment's own outermost hosts, so hosts in no segment beyond them stay untinted; their
    hover text says `segment: none`. A segment without a divider (the only one shown, or no room for a straight
    divider) is still tinted over its own hosts. If two segments are kept apart but a host of one still reaches past a
    host of the next, the bottom bar names both (`No divider between amber and green: X (amber) reaches past Y
    (green)`).

  **Lanes** and **Segments** in the controls switch each off (kept in the address as `lanes=off` and
  `segments=off`). **Lanes** appears when the hosts drawn fall into more than one lane, **Segments** when they use
  more than one segment.
- **Service problems:** a ring around a host's dot shows its worst service problem: red for critical, orange for
  warning, purple for unknown. The ring is solid while any problem is unhandled, and dashed and faded when all of
  them are acknowledged or in downtime. A legend in the bottom-left corner explains the colours.
- **Hosts outside the group:** they're drawn faded and in italics. "The group" is the host group being graphed, or
  any of them when several are.
- **Hovering a host:** highlights everything above and below it, along with the arrows on those chains, and dims
  the rest. The hover text shows the host's state, its service counts and its zone. Click a host's name to open it in
  Icinga Web, or its dot (or service ring) to open the list of its services; each extra dot of a host checked from
  several zones opens that object's services.

The layout tries to:

- keep arrows horizontal, by lining each host up with one of the hosts it connects to;
- cross as few arrows as possible, and avoid running arrows through boxes or host names;
- match the shape of the browser window, so the diagram fills it at full text size.

## Using it

- **Moving around:**
  - Scroll the mouse wheel, or pinch on a trackpad, to zoom in and out around the pointer.
  - Drag to move the diagram, or hold Shift and scroll.
- **Buttons** (top right): zoom in, zoom out, **Fit** (the whole diagram), **Width** (the diagram fills 90% of the
  window's width; the point in the vertical middle of the view stays there, so drag up and down for the rest),
  **Height** (the diagram fills 90% of
  the window's height, with a margin above and below; the point in the middle of the view stays there, so drag
  sideways for the rest), **1:1** (100%) and **Full screen** (Esc to
  leave).
- **Quick links:** the host groups listed in the **Quick links** setting appear as links in a box at the
  top left (patterns like `xray*` list the matching offered host groups). Each opens the graph of that host group
  with the options ticked on the page (notified services, collapsed members, short names, kinds, lanes, segments),
  without a host or host group selection; the one shown is in bold. The box's heading folds it away, which this
  browser remembers. While it is unfolded, the graph is fitted to the room right of it (at most a third of the
  width), so the two don't overlap; folding it gives the room back.
- **Choosing host groups:** the host group button (it shows the group being graphed) lists the host groups offered
  in the module settings, with a filter box. Tick one or several: the graph then has the hosts of all ticked
  groups, drawn as members, plus the hosts with a direct dependency on one of them, drawn as outside hosts. Changing
  the groups loads a new graph. **Default** goes back to the default host group. The button is hidden when the
  settings offer only the default.
- **Showing a subset:** the host button (it reads **All hosts ▾** until you choose) opens a checklist, with a filter
  box, of every host without children in the graph. The graph then shows the ticked hosts plus everything above
  them: their parents, their parents' parents, and so on. **Show all** goes back to everything.
- **Bookmarking:** both choices are kept in the page address, as repeated `hostgroup` and `host` parameters.
  Bookmark or share it like any other link, for example:

  ```
  https://icinga.example.com/icingaweb2/topologygraph?hostgroup=databases
  https://icinga.example.com/icingaweb2/topologygraph?hostgroup=databases&hostgroup=messaging
  https://icinga.example.com/icingaweb2/topologygraph?host=db-1&host=cache-1&hostgroup=databases
  ```

  Group names are the Icinga object names, not display names. Unknown hosts are ignored, and so are host groups the
  settings don't offer: the page drops them from the address and says so at the bottom.

- **Collapsing members:** **Collapse members** leaves out synthetic hosts' members and draws the synthetic hosts
  in their place, as `members=collapsed`. See [What the graph shows](#what-the-graph-shows).
- **Ignoring services without notifications:** tick **Notified services only** to leave out services that have
  notifications disabled. They then don't count towards the service rings or the counts in the hover text. The
  option is kept in the page address as `services=notified`, and combines with a host selection, for example
  `…/topologygraph?host=db-1&services=notified`.
- **Loading:** while the data is fetched and the graph laid out, a card in the middle shows what is happening, with
  a progress bar. Later re-layouts, for example after choosing a subset, show a slim bar at the top instead.
- **Live updates:** while the page is visible, the graph fetches fresh data at the refresh interval (15 seconds by
  default) and catches up straight away when you return to the tab. A change of host state only recolours the existing drawing, so your zoom and
  position stay put. If hosts or dependencies were added or removed, the graph is laid out again. The bottom-right
  corner shows when it last updated.

## Layout

The module lays the graph out itself:

- the rightmost groups are wrapped into side-by-side lists, so many checks don't make the graph tall;
- the diagram's shape follows the window;
- arrows are smooth curves;
- hosts glide to their new places when the graph is laid out again, unless the viewer's system asks for reduced
  motion.

On the test samples (1400×800 window):

| sample | crossings | arrows through boxes/labels | level arrows | shown at |
|---|---|---|---|---|
| 23 parents | 2 | 0 | 1/14 | 100% |
| random 40 | 10 | 4 | 5/26 | 100% |

Earlier versions also offered the ELK (Eclipse Layout Kernel) and a hybrid layout; they were dropped. Old bookmarks
with `layout=elk` or `layout=hybrid` open in this layout.

## Prerequisites

- Icinga Web 2, with the icinga-php-library (0.11.0 or later)
- Icinga 2 with the REST API enabled and an API user (see below)
- A host group to draw by default (`synthetic` unless you choose another in the settings)
- Host parent/child relationships defined as Icinga 2 `Dependency` objects

The graph is built from `Dependency` objects only. If your parents are kept in a custom variable, add an apply rule
that turns it into dependencies, for example:

```
apply Dependency "host-parent" for (parent in host.vars.parents) to Host {
  parent_host_name = parent
  assign where host.vars.parents
}
```

## Installation

1. Clone the repository into the Icinga Web 2 `modules` directory as `topologygraph` (the folder name must match the
   module name):

   ```
   git clone https://github.com/gunther788/icinga-topologygraph.git /usr/share/icingaweb2/modules/topologygraph
   ```

2. Enable the module in the Icinga Web 2 web interface, or on the command line:

   ```
   icingacli module enable topologygraph
   ```

## Configuration

1. Add an API user to Icinga 2, for example in `api-users.conf`:

   ```
   object ApiUser "topologygraph" {
     password = "change-me"
     permissions = [ "objects/query/Host", "objects/query/HostGroup", "objects/query/Dependency", "objects/query/Service" ]
   }
   ```

2. In Icinga Web 2, go to **Configuration → Modules → topologygraph → Config**.
3. Fill in the settings:
   - **API user, password, endpoint (host name) and port** of the Icinga 2 API;
   - **Web UI:** where host links open, Icinga Web 2 (monitoring) or Icinga DB Web;
   - **Default host group:** graphed until another is chosen on the page (default `synthetic`);
   - **Offered host groups:** the host groups that can be chosen on the page, one pattern per line (see below);
   - **Environments**, **Lanes**, **Hosts in no lane** and **Segments:** see
     [What the graph shows](#what-the-graph-shows);
   - **Quick links:** host groups to link to, top left (see [Using it](#using-it));
   - **Refresh interval:** seconds between updates while the graph is open (default 15, at least 5).
4. Save the changes, then open **Topology Graph** from the menu.

Without `objects/query/Service` the graph still works, but without service rings. The hover text then says that
service details are not available. Without `objects/query/HostGroup`, only the default host group is offered.

### Offered host groups

With many host groups, the page offers only those matching the patterns in **Offered host groups**, one per line,
matched against the host group's object name:

```
synthetic
app-*
dc-?-backend
!*-test
```

- A name without wildcards offers exactly that group.
- `*` matches any characters, and `?` matches exactly one.
- A line starting with `!` leaves out the groups it matches, even when another line matches them. Above, `app-shop`
  is offered, but `app-shop-test` isn't.
- The default host group is always offered.
- Left empty, only the default host group is offered, which is how the module worked before this setting.

This list is also the allowlist: a `hostgroup=` in the page address that isn't offered is ignored, so nobody can
graph other host groups by editing the address. The patterns are matched on the Icinga side with `match()`, so only
the matching groups are fetched, and the list is cached for five minutes. The settings page stores the patterns on
one line, separated by commas.

Font size and spacing are constants (`FONT_SIZE` and `BASE`) near the top of `public/js/module.js`.

## Why is a host missing, or gray?

The graph has the hosts in the graphed host groups, plus the hosts with a host-to-host dependency on one of them.
Only hosts in the graphed groups are drawn as members (bold, blue arrows); all others are drawn as outside hosts
(gray). So a host is missing if it has no dependency to or from a host of the graphed groups, and it is gray if it
isn't in one of them itself. Ticking hosts in the host checklist only narrows the graph; it never adds hosts.

To see this for your hosts, open **Explain this view as JSON** at the foot of the host checklist, or the address
directly:

```
https://icinga.example.com/icingaweb2/topologygraph/index/explain?hostgroup=webservers&host=web-7
```

It takes the same `hostgroup` and `host` parameters as the graph page and returns:

- `hosts`: every drawn host, with
  - `drawn_as` (`member` or `outside`) and `why_drawn`, for example `in host group webservers` or `child of
    probe-a`;
  - `groups`, `parents` and `children`;
  - `shown` and `why_shown` for the host selection, for example `selected` or `parent of shown host web-1`.
- `links`: every line, and whether it `touches a member` or is `between two outside hosts`.
- `selected_but_not_drawn`: the selected hosts that are not in the graph, with the reason and their host-to-host
  dependencies.
- `hostgroups_ignored`: groups in the address that the settings don't offer.

For selected hosts that aren't drawn, this makes two more API requests (those hosts and their dependencies), which
are not cached.

## Load on the Icinga API

Each update makes a handful of small requests, each filtered on the Icinga side:

1. the hosts in the graphed groups;
2. the host-to-host dependencies that touch them;
3. only with synthetic hosts in the groups: their members, with every source of each (`host.name in names ||
   host.vars.real_host in names`; a second round when a listed member is itself another host's source), and the
   hosts of their `member_groups`;
4. the hosts outside the groups at the other end of the dependencies;
5. the dependencies between those outside hosts, for example between a host in the DMZ and one in the backend. This
   adds lines between hosts that are already drawn, never more hosts;
6. the services of all drawn hosts;
7. only with synthetic hosts drawn outside the groups: their members and sources, for the counts;
8. only with synthetic hosts: the aggregator's results, from their `health` services.

Host requests include the hosts' custom variables, to read `vars.synthetic`, `vars.real_host` and `vars.home`;
only a summary of each aggregation is sent on to the page.

The finished graph is cached on the Icinga Web server for half the refresh interval, separately for each combination
of host groups, in a folder in the system's temporary directory. Several people looking at the same host groups
therefore share one set of requests. Failed requests are not cached.

The list of offered host groups is one more request, cached for five minutes. It is made only when the settings
offer more than the default host group.

## Upgrading from clustergraph

If you ran this fork under its old name, `clustergraph`:

1. Disable the old module:

   ```
   icingacli module disable clustergraph
   ```

2. Rename the module folder, point it at the renamed repository and update it:

   ```
   mv /usr/share/icingaweb2/modules/clustergraph /usr/share/icingaweb2/modules/topologygraph
   git -C /usr/share/icingaweb2/modules/topologygraph remote set-url origin https://github.com/gunther788/icinga-topologygraph.git
   git -C /usr/share/icingaweb2/modules/topologygraph pull
   ```

   GitHub redirects the old `icinga-clustergraph` address, so a pull works without changing the remote, but the new
   address is safer.

3. Move the settings:

   ```
   mv /etc/icingaweb2/modules/clustergraph /etc/icingaweb2/modules/topologygraph
   ```

4. Enable the new module:

   ```
   icingacli module enable topologygraph
   ```

5. Update anything that refers to the old name:
   - bookmarks, which now start `…/topologygraph` instead of `…/clustergraph`;
   - Icinga Web roles that grant `module/clustergraph`, which should grant `module/topologygraph`.

Add `objects/query/Service` and `objects/query/HostGroup` to the API user's permissions if it doesn't have them
yet.

### Bookmarks with `hostgroup=`

`hostgroup=` used to narrow the graph of the configured host group to the hosts of another group, and everything
above them. It now chooses which host groups to graph, so such a bookmark shows that group's hosts and their direct
neighbours instead, and only if the group is offered in the settings. `host=` bookmarks work as before.

## Tests

The `tests/` folder has PHP tests for the data the module sends and browser tests for the graph itself. See
[tests/README.md](tests/README.md) for how to run them.

## Limitations

- On very large graphs (more than 400 arrows) the slower layout refinements are skipped to keep the page
  responsive, so the layout may be less tidy.
- Only one arrow into a host can be level when its parents sit at different heights, so graphs where most hosts have
  several parents will still have sloped arrows.
- On touch devices, dragging on the graph moves the diagram instead of scrolling the page.

## Contributing

Changes go to https://github.com/gunther788/icinga-topologygraph. The original zone and endpoint graph lives
upstream at https://github.com/sol1/icinga-clustergraph.

## License

All code here is licensed under GPL V2, except the bundled libraries in `public/js/vendor/`:

- D3: ISC licence;
