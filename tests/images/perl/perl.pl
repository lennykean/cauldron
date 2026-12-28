# Threads-free Perl with modules from its standard library.
use v5.40;
use Data::Dumper;
use Digest::SHA qw(sha256_hex);
use Encode qw(encode_utf8);
use File::Find;
use File::Temp qw(tempdir);
use HTTP::Tiny;
use IO::Select;
use IO::Socket::INET;
use JSON::PP;
use List::Util qw(reduce shuffle uniq);
use Storable qw(dclone);
use Time::HiRes qw(sleep time);
use Time::Local qw(timegm);

$Data::Dumper::Sortkeys = $Data::Dumper::Indent = 1;
print Dumper({ list => [1, "two", undef], code => \"text" });
say JSON::PP->new->canonical->encode({ b => [1, 2.5, JSON::PP::true], a => "ä" });
say reduce { $a * $b } 1 .. 10;
say join ",", uniq(1, 1, 2), scalar(my @all = shuffle(1 .. 50));
say sha256_hex("text"), " ", length encode_utf8("äöü");
say timegm(0, 0, 0, 1, 0, 2024), " ", dclone({ x => [1, 2] })->{x}[1];
my sub twice ($x) { $x * 2 }
say twice(21), " ", "aaa" =~ s/a/b/gr, " ", sprintf("%vd", "1.2.3"), " ", join "|", "k1=v1;k2=v2" =~ /(\w+)=(\w+)/g;

package Animal { sub new ($class, %args) { bless {%args}, $class } sub speak ($self) { "$self->{name} says " . $self->sound } }
package Dog { our @ISA = "Animal"; sub sound { "Wuff" } }
package main;
say Dog->new(name => "Rex")->speak;

my $folder = tempdir(CLEANUP => 1);
mkdir "$folder/$_" for qw(a b);
open(my $file, ">", "$folder/a/x") or die $!;
print $file "x" x 1000;
close $file;
my @found;
find(sub { push @found, $File::Find::name =~ s/^\Q$folder\E//r }, $folder);
say join " ", sort @found;
eval { die { code => 42 } };
say "caught $@->{code}";

# A web server in a child, with one process for each connection.
my $server = IO::Socket::INET->new(Listen => 5, LocalAddr => "127.0.0.1", ReuseAddr => 1) or die $@;
my $port = $server->sockport;
my $parent = $$;
my $child = fork // die $!;
if (!$child) {
    $SIG{TERM} = sub { exit 0 };
    $SIG{CHLD} = "IGNORE";
    while (my $connection = $server->accept) {
        next if fork;
        my $request = <$connection>;
        while (<$connection> =~ /\S/) { }
        my $body = "you asked for " . (split " ", $request)[1];
        print $connection "HTTP/1.1 200 OK\r\nContent-Length: " . length($body) . "\r\nConnection: close\r\n\r\n$body";
        exit;
    }
}
my $http = HTTP::Tiny->new;
say $http->get("http://127.0.0.1:$port/$_")->{content} for 1 .. 3;
kill TERM => $child;
waitpid $child, 0;
say "server ended with $?";

my $start = time;
sleep 0.05;
say time - $start >= 0.05 ? "slept" : "too short";
my ($left, $right) = IO::Socket->socketpair(AF_UNIX, SOCK_STREAM, PF_UNSPEC);
syswrite $left, "pair";
say IO::Select->new($right)->can_read(0) ? "readable" : "nothing";
sysread $right, my $data, 100;
say $data;
