import { commands } from '../src/commands.ts';

export default [
  commands('ruby', {
    version: ['ruby', '--version'],
    print: ['ruby', '-e', 'puts "hello"'],
    exception: { run: ['ruby', '-e', 'raise "nobody rescues this"'] },
    input: { run: ['ruby', '-ne', 'puts $_.chomp.reverse'], input: 'abc\ndef\n' },
    basics: 'ruby basics.rb',
    concurrent: 'ruby concurrent.rb',
    sockets: 'ruby sockets.rb',
    jit: 'ruby --yjit -e "def f(n) = n < 2 ? n : f(n - 1) + f(n - 2); puts f(25); puts RubyVM::YJIT.enabled?"',
    'gem-list': 'gem list --local | head -n 20',
    'gem-install': `
      cd /tmp
      mkdir -p greeting/lib; cd greeting; echo 'def greet = puts("hello from a gem")' >lib/greeting.rb
      echo 'Gem::Specification.new { |s| s.name, s.version, s.summary, s.authors, s.files = "greeting", "1.0", "x", ["x"], ["lib/greeting.rb"] }' >greeting.gemspec
      gem build greeting.gemspec 2>/dev/null | grep File; gem install --local --no-document greeting-1.0.gem; ruby -rgreeting -e greet
    `,
    irb: { run: ['irb', '-f', '--noverbose'], input: 'x = 6 * 7\nx.class\n[1, 2].map { it * 2 }\n' },
    start: { benchmark: 'Starts Ruby 5 times', run: 'for i in 1 2 3 4 5; do ruby -e 0; done' },
    compute: { benchmark: 'Methods, blocks, arrays and strings', run: 'ruby compute.rb' },
  }),

  // Sinatra on Puma, with SQLite. The gems with C code were compiled when the image was made.
  commands('ruby-web', {
    'web-application': 'sh /app/use.sh',
  }, { files: [] }),
];
