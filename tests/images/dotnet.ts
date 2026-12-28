import { commands } from '../src/commands.ts';

export default [
  commands('dotnet', {
    runtimes: ['dotnet', '--list-runtimes'],
    hello: ['dotnet', '/app/Program.dll', 'a', 'b'],
    // Without the compiler that makes better code later.
    'one-compiler': { run: ['dotnet', '/app/Program.dll'], env: ['DOTNET_TieredCompilation=0'] },
    crash: 'dotnet /app/Program.dll crash; echo $?',
    everything: 'dotnet /app/Program.dll everything',
    start: { benchmark: 'Starts .NET 3 times', run: 'for i in 1 2 3; do dotnet /app/Program.dll; done' },
    compute: { benchmark: 'Loops and a hash map', run: 'dotnet /app/Program.dll compute' },
  }),
  // Microsoft's own image, with ASP.NET and nothing else. The first answer takes the longest.
  // Its start page asks DNS for its own name, and these tests have no network. This page does not.
  commands('dotnet-web', {
    page: {
      run: [
        '/busybox', 'sh', '-c',
        'cd /app; ./AspNetCoreRazorApp >/dev/null 2>&1 & ' +
        'until /busybox wget -qO- http://127.0.0.1:8080/Privacy >/dev/null 2>&1; do /busybox sleep 0.2; done; ' +
        'for i in 1 2 3; do /busybox wget -qO- http://127.0.0.1:8080/Privacy | /busybox grep -i "<title>"; done; ' +
        '/busybox kill $!; wait $!; echo $?',
      ],
      limit: 300,
    },
  }),
  // Everything that a person needs who starts with .NET: a new project, the compiler, and a run.
  commands('dotnet-sdk', {
    'new-and-run': {
      run: 'dotnet new console -o /tmp/hello >/dev/null && dotnet run --project /tmp/hello; echo $?',
      env: ['DOTNET_CLI_TELEMETRY_OPTOUT=1', 'DOTNET_NOLOGO=1', 'HOME=/tmp'],
      limit: 900,
    },
    // It loads the project itself, and has a thread for each folder that it looks at. That needs more
    // addresses than anything else here.
    watch: {
      run:
        'cd /tmp && dotnet new console -o watched >/dev/null && cd watched || exit; ' +
        'dotnet watch run --non-interactive >/tmp/log 2>&1 & ' +
        'saw() { for i in $(seq 600); do grep -q "$1" /tmp/log && echo "$1" && return; sleep 1; done; tail -30 /tmp/log; exit 1; }; ' +
        'saw "^Hello, World!"; sleep 3; sed -i "s/Hello, World/After the change/" /tmp/watched/Program.cs; saw "^After the change!"',
      env: ['DOTNET_CLI_TELEMETRY_OPTOUT=1', 'DOTNET_NOLOGO=1', 'HOME=/tmp'],
      limit: 900,
    },
  }),
];
