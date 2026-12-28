export const whyNotOpen = (port: number, why: 'inUse' | 'forbidden', protocol: 'tcp' | 'udp' = 'tcp'): string =>
  `Port ${port}${protocol === 'udp' ? '/udp' : ''} did not open on this PC, because ${why === 'inUse' ? 'another program uses it' : 'the system does not allow it'}.`;
