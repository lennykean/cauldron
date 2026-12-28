// Decides where everything is in the picture of the network.
//
// Requests travel from the left to the right, as people read. On the left are the published ports,
// so what they lead to comes first, and a database that nobody outside can reach is far on the
// right. After it come the hosts outside. Containers that share a network are close together.

export interface LayoutNode {
  id: string;
  radius: number;
  networks: string[];
  /** The IDs of containers that it connects to. */
  calls: string[];
  /** The IDs of the published ports that lead to it. */
  ports: string[];
  /** What it connects to outside. If several containers here use the same host, it has one place. */
  hosts: { id: string; name: string }[];
}

export interface Place {
  x: number;
  y: number;
}

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Between two columns, and between two containers above each other. Below each one there is its name. */
const ACROSS = 112;
const BELOW = 62;
/** Around everything that belongs together, and the names of networks above it. */
const MARGIN = 58;
const NETWORK_NAME = 26;
/** From the containers to the ports and hosts, which are outside of all networks, and between two of those. */
const TO_PORTS = 84;
const TO_HOSTS = 104;
const PORT_HEIGHT = 25;
/** The names of hosts can have a second line. */
const HOST_HEIGHT = 40;
/** For the names of ports and hosts, which are on the far side of their places. */
const PORT_NAME = 104;
const HOST_NAME = 200;

/** The places of all nodes, ports and hosts. `aspect` is the width of the window divided by its height. */
export function layOut(nodes: LayoutNode[], aspect: number): { places: Map<string, Place>; bounds: Bounds } {
  return pack(split(nodes).map(place), aspect);
}

/** Puts containers together that can reach each other. */
function split(nodes: LayoutNode[]): LayoutNode[][] {
  const groupOf = new Map<string, Set<LayoutNode>>();
  const groups = new Set<Set<LayoutNode>>();
  for (const node of nodes) {
    const group = new Set([node]);
    groups.add(group);
    for (const network of node.networks) {
      const other = groupOf.get(network);
      if (other && other !== group) {
        for (const member of other) {
          group.add(member);
          for (const each of member.networks) groupOf.set(each, group);
        }
        groups.delete(other);
      }
      groupOf.set(network, group);
    }
  }
  const order = new Map(nodes.map((node, i) => [node, i]));
  return [...groups].map((group) => [...group].sort((a, b) => order.get(a)! - order.get(b)!)).sort((a, b) => order.get(a[0]!)! - order.get(b[0]!)!);
}

interface Island extends Bounds {
  places: Map<string, Place>;
}

function place(nodes: LayoutNode[]): Island {
  const columns = sortColumns(intoColumns(nodes));
  const places = new Map<string, Place>();
  let x = 0;
  let before = 0;
  for (const column of columns) {
    const widest = Math.max(0, ...column.map(({ radius }) => radius));
    if (places.size) x += before + widest + ACROSS;
    before = widest;
    const height = column.reduce((sum, { radius }) => sum + radius * 2 + BELOW, -BELOW);
    let y = -height / 2;
    for (const node of column) {
      places.set(node.id, { x, y: y + node.radius });
      y += node.radius * 2 + BELOW;
    }
  }
  loosen(columns, places);
  const box = around(nodes, places);
  const ports = placeBeside(nodes, places, box.left - TO_PORTS, PORT_HEIGHT, ({ ports }) => ports.map((id) => ({ id, name: id })));
  const hosts = placeBeside(nodes, places, box.right + TO_HOSTS, HOST_HEIGHT, ({ hosts }) => hosts);
  const ys = [...ports, ...hosts];
  return {
    places,
    left: ports.length ? box.left - TO_PORTS - PORT_NAME : box.left - MARGIN,
    right: hosts.length ? box.right + TO_HOSTS + HOST_NAME : box.right + MARGIN,
    top: Math.min(box.top - MARGIN - NETWORK_NAME, ...ys.map((y) => y - PORT_HEIGHT)),
    bottom: Math.max(box.bottom + MARGIN, ...ys.map((y) => y + HOST_HEIGHT)),
  };
}

/** Puts ports or hosts into a column, each one as high as the containers that it belongs to. Returns their heights. */
function placeBeside(nodes: LayoutNode[], places: Map<string, Place>, x: number, height: number, choose: (node: LayoutNode) => { id: string; name: string }[]): number[] {
  const wishes = nodes.flatMap((node) => {
    const own = choose(node);
    return own.map((each, i) => ({ ...each, y: places.get(node.id)!.y + (i - (own.length - 1) / 2) * height }));
  });
  const column = [...Map.groupBy(wishes, ({ name }) => name).values()].map((same) => ({ ids: same.map(({ id }) => id), y: same.reduce((sum, { y }) => sum + y, 0) / same.length }));
  column.sort((a, b) => a.y - b.y);
  for (let round = 0; round < 80; round++) {
    for (let i = 1; i < column.length; i++) {
      const overlap = column[i - 1]!.y + height - column[i]!.y;
      if (overlap <= 0.01) continue;
      column[i - 1]!.y -= overlap / 2;
      column[i]!.y += overlap / 2;
    }
  }
  for (const { ids, y } of column) for (const id of ids) places.set(id, { x, y });
  return column.map(({ y }) => y);
}

/** The first column has what is published. Everything that a container connects to is further inside. */
function intoColumns(nodes: LayoutNode[]): LayoutNode[][] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const callers = Map.groupBy(
    nodes.flatMap((node) => node.calls.filter((id) => byId.has(id) && id !== node.id).map((to) => ({ from: node.id, to }))),
    ({ to }) => to,
  );
  const depths = new Map<string, number>();
  const depthOf = (id: string, path: Set<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (path.has(id)) return 0; // Two that call each other.
    const from = byId.get(id)!.ports.length ? [] : (callers.get(id) ?? []);
    const depth = Math.max(-1, ...from.map((call) => depthOf(call.from, new Set(path).add(id)))) + 1;
    depths.set(id, depth);
    return depth;
  };
  for (const { id } of nodes) depthOf(id, new Set());
  // Nobody calls a worker. Its place is one step in front of what it works with.
  for (const node of nodes) {
    const servers = node.calls.filter((id) => byId.has(id) && id !== node.id);
    if (!node.ports.length && !callers.has(node.id) && servers.length) depths.set(node.id, Math.max(0, Math.min(...servers.map((id) => depths.get(id)!)) - 1));
  }
  const columns: LayoutNode[][] = [];
  for (const node of nodes) (columns[depths.get(node.id)!] ??= []).push(node);
  return balance([...columns].map((column) => column ?? []).filter((column) => column.length));
}

/** Many containers without any connection would be one endless column. */
function balance(columns: LayoutNode[][]): LayoutNode[][] {
  return columns.flatMap((column) => {
    const longest = Math.max(5, Math.ceil(Math.sqrt(column.length) * 1.3));
    return Array.from({ length: Math.ceil(column.length / longest) }, (_, i) => column.slice(i * longest, (i + 1) * longest));
  });
}

/** Moves containers next to those that they are connected to, so that few lines cross. */
function sortColumns(columns: LayoutNode[][]): LayoutNode[][] {
  const position = new Map(columns.flatMap((column) => column.map(({ id }, i) => [id, (i + 0.5) / column.length] as const)));
  const linked = links(columns.flat());
  for (let round = 0; round < 6; round++) {
    for (const column of round % 2 ? columns : columns.toReversed()) {
      const wish = new Map(column.map((node, i) => {
        const others = linked.get(node.id)!.filter((id) => !column.some((each) => each.id === id));
        return [node, others.length ? others.reduce((sum, id) => sum + position.get(id)!, 0) / others.length + i * 1e-6 : position.get(node.id)!];
      }));
      column.sort((a, b) => wish.get(a)! - wish.get(b)!);
      column.forEach(({ id }, i) => position.set(id, (i + 0.5) / column.length));
    }
  }
  return columns;
}

function links(nodes: LayoutNode[]): Map<string, string[]> {
  const all = new Map<string, string[]>(nodes.map(({ id }) => [id, []]));
  for (const { id, calls } of nodes) {
    for (const other of calls) {
      if (!all.has(other) || other === id) continue;
      all.get(id)!.push(other);
      all.get(other)!.push(id);
    }
  }
  return all;
}

/** Straight columns look like a table. This lets every container move towards what it is connected to. */
function loosen(columns: LayoutNode[][], places: Map<string, Place>): void {
  const linked = links(columns.flat());
  for (let round = 0; round < 60; round++) {
    for (const column of columns) {
      for (const { id } of column) {
        const others = linked.get(id)!;
        if (!others.length) continue;
        const at = places.get(id)!;
        at.y += (others.reduce((sum, other) => sum + places.get(other)!.y, 0) / others.length - at.y) * 0.25;
      }
      for (let i = 0; i < 4; i++) {
        for (let j = 1; j < column.length; j++) {
          const [a, b] = [column[j - 1]!, column[j]!];
          const overlap = places.get(a.id)!.y + a.radius + BELOW + b.radius - places.get(b.id)!.y;
          if (overlap <= 0) continue;
          places.get(a.id)!.y -= overlap / 2;
          places.get(b.id)!.y += overlap / 2;
        }
      }
    }
  }
  // The outer ones of a long column bend towards their neighbors, like an arch.
  for (const [i, column] of columns.entries()) {
    if (column.length < 3) continue;
    const ys = column.map(({ id }) => places.get(id)!.y);
    const [middle, half] = [(Math.min(...ys) + Math.max(...ys)) / 2, (Math.max(...ys) - Math.min(...ys)) / 2];
    const side = i === columns.length - 1 && columns.length > 1 ? -1 : 1;
    for (const { id } of column) places.get(id)!.x += side * 34 * ((places.get(id)!.y - middle) / half) ** 2;
  }
}

function around(nodes: LayoutNode[], places: Map<string, Place>): Bounds {
  const edge = (side: (at: Place, radius: number) => number) => nodes.map(({ id, radius }) => side(places.get(id)!, radius));
  return {
    left: Math.min(...edge(({ x }, r) => x - r)),
    right: Math.max(...edge(({ x }, r) => x + r)),
    top: Math.min(...edge(({ y }, r) => y - r)),
    bottom: Math.max(...edge(({ y }, r) => y + r)),
  };
}

/** Puts the islands into rows, and chooses the width that fills the window best. */
function pack(islands: Island[], aspect: number): { places: Map<string, Place>; bounds: Bounds } {
  const widths = islands.map(({ left, right }) => right - left);
  const total = widths.reduce((sum, width) => sum + width, 0);
  let best: { size: number; rows: Island[][] } | undefined;
  for (let width = Math.max(0, ...widths); ; width += Math.max(60, total / 12)) {
    const rows = intoRows(islands, width);
    const height = rows.reduce((sum, row) => sum + heightOf(row), 0);
    const widest = Math.max(1, ...rows.map((row) => row.reduce((sum, { left, right }) => sum + right - left, 0)));
    // How much everything has to shrink to fit.
    const size = Math.max(widest / aspect, height);
    if (!best || size < best.size * 0.98) best = { size, rows };
    if (rows.length <= 1) break;
  }
  const places = new Map<string, Place>();
  let y = 0;
  let farthest = 0;
  for (const row of best.rows) {
    const height = heightOf(row);
    let x = 0;
    for (const { places: inside, left, right, top, bottom } of row) {
      for (const [id, at] of inside) places.set(id, { x: x - left + at.x, y: y + (height - bottom + top) / 2 - top + at.y });
      x += right - left;
    }
    farthest = Math.max(farthest, x);
    y += height;
  }
  return { places, bounds: { left: 0, top: 0, right: farthest, bottom: y } };
}

const heightOf = (row: Island[]) => Math.max(...row.map(({ top, bottom }) => bottom - top));

function intoRows(islands: Island[], width: number): Island[][] {
  const rows: Island[][] = [];
  let left = 0;
  for (const island of islands) {
    const own = island.right - island.left;
    if (!rows.length || own > left + 0.5) {
      rows.push([]);
      left = width;
    }
    rows.at(-1)!.push(island);
    left -= own;
  }
  return rows;
}
