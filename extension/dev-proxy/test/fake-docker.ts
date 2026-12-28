import { errorResponse, jsonResponse, streamOf, type ApiRequest, type ApiResponse, type Connection } from '@cauldron/api-client';

const id = (digit: string) => digit.repeat(64);
const label = { 'cauldron.dev': 'true' };

/**
 * Stands in for Docker, so that a test can try to do damage without doing any.
 *
 * It holds one of everything with the label ("ours") and one without ("other"). It ignores
 * filters and always sends both, so the tests also show that the proxy checks for itself.
 */
export class FakeDocker implements Connection {
  static readonly ours = { container: id('a'), network: id('b'), volume: 'our-volume', exec: id('c') };
  static readonly other = { container: id('1'), network: id('2'), volume: 'other-volume', exec: id('3') };

  /** Every request that got past the proxy. */
  readonly requests: { method: string; path: string; query: URLSearchParams; body: any; headers: Record<string, string> }[] = [];
  /** Sent by `/events`. */
  events: object[] = [];

  readonly containers = [
    { Id: FakeDocker.ours.container, Names: ['/our-container'], State: 'running', Labels: { ...label }, Mounts: [] },
    { Id: FakeDocker.other.container, Names: ['/other-container'], State: 'running', Labels: { 'cauldron.dev': 'false' }, Mounts: [] },
  ];
  readonly networks = [
    { Id: FakeDocker.ours.network, Name: 'our-network', Labels: { ...label }, Containers: { [FakeDocker.ours.container]: { Name: 'our-container' }, [FakeDocker.other.container]: { Name: 'other-container' } } },
    { Id: FakeDocker.other.network, Name: 'other-network', Labels: {}, Containers: {} },
    { Id: id('4'), Name: 'host', Labels: {}, Containers: {} },
  ];
  readonly volumes = [
    { Name: FakeDocker.ours.volume, Labels: { ...label } as Record<string, string> | null },
    { Name: FakeDocker.other.volume, Labels: null },
  ];
  readonly images = [{ Id: 'sha256:' + id('5'), RepoTags: ['app:1'], Config: { Volumes: { '/image-data/': {} }, ExposedPorts: { '80/tcp': {} } } as object }];

  /** Requests that would change something. */
  get changes() {
    return this.requests.filter(({ method }) => method !== 'GET' && method !== 'HEAD');
  }

  async request({ method, path, body, headers = {}, upgrade }: ApiRequest): Promise<ApiResponse> {
    const url = new URL(path, 'http://docker');
    const route = url.pathname.replace('/v1.45', '');
    this.requests.push({ method, path: route, query: url.searchParams, body: body && JSON.parse(body), headers });
    const [, kind, name = '', action] = route.split('/').map(decodeURIComponent);
    const find = <T extends { Id?: string; Name?: string }>(list: T[]) => {
      const found = list.find((item) => item.Id === name || item.Name === name);
      return found ? jsonResponse(200, found) : errorResponse(404, 'no such object');
    };

    switch (method === 'GET' && kind) {
      case 'containers':
        return name === 'json' ? jsonResponse(200, this.containers) : action === 'json' ? find(this.containers) : jsonResponse(200, {});
      case 'networks':
        return name ? find(this.networks) : jsonResponse(200, this.networks);
      case 'volumes':
        return name ? find(this.volumes) : jsonResponse(200, { Volumes: this.volumes });
      case 'images': {
        const image = this.images.find(({ RepoTags }) => RepoTags.includes(name));
        return name === 'json' ? jsonResponse(200, this.images) : image ? jsonResponse(200, image) : errorResponse(404, `No such image: ${name}`);
      }
      case 'exec': {
        const owner = { [FakeDocker.ours.exec]: FakeDocker.ours.container, [FakeDocker.other.exec]: FakeDocker.other.container }[name];
        return owner ? jsonResponse(200, { ID: name, ContainerID: owner }) : errorResponse(404, 'no such exec');
      }
      case 'events':
        return { status: 200, headers: {}, body: streamOf(new TextEncoder().encode(this.events.map((event) => JSON.stringify(event) + '\n').join(''))) };
      case 'info':
        return jsonResponse(200, { Containers: 2, ContainersRunning: 2, ContainersPaused: 0, ContainersStopped: 0 });
    }
    if (route === '/volumes/create') {
      const existing = this.volumes.find(({ Name }) => Name === JSON.parse(body!).Name);
      return jsonResponse(201, existing ?? { Name: JSON.parse(body!).Name, Labels: JSON.parse(body!).Labels });
    }
    if (route === '/images/create') {
      const image = `${url.searchParams.get('fromImage')}:${url.searchParams.get('tag')}`;
      if (!this.images.some(({ RepoTags }) => RepoTags.includes(image))) this.images.push({ Id: 'sha256:' + id('6'), RepoTags: [image], Config: {} });
    }
    if (route.endsWith('/create')) return jsonResponse(201, { Id: id('f'), Warnings: [] });
    return { ...jsonResponse(200, {}), input: upgrade ? new WritableStream() : undefined };
  }
}
