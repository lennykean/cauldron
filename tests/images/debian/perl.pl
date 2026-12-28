# Perl is part of every Debian. Text, processes and sockets.
use strict;
use warnings;
use IO::Socket;
use List::Util qw(sum max);
use POSIX qw(floor strftime);

my %count;
$count{lc $1}++ while "The cat and the dog and the bird" =~ /(\w+)/g;
print join(", ", map { "$_=$count{$_}" } sort { $count{$b} <=> $count{$a} || $a cmp $b } keys %count), "\n";
printf "%05.2f %x %s %s\n", 3.14159, 255, sum(1 .. 10), max(3, 9, 2);
print strftime("%Y-%m-%d", gmtime(0)), " ", floor(-1.5), " ", 2**53, " ", 10 / 3, "\n";
(my $text = "hello world") =~ s/(\w+)/\u$1/g;
print "$text ", scalar reverse("abc"), " ", join("|", split /,\s*/, "a, b,c"), "\n";

open my $file, ">", "/tmp/perl" or die;
print $file "line $_\n" for 1 .. 3;
close $file;
open $file, "<", "/tmp/perl" or die;
my @lines = <$file>;
print scalar(@lines), " ", $lines[-1];
print -s "/tmp/perl", " ", (-d "/tmp" ? "folder" : "file"), " ", join(",", sort glob "/etc/pass*[!-]"), "\n";
eval { open my $missing, "<", "/nosuchfile" or die "$!\n"; };
print $@;

pipe my $reader, my $writer or die;
my $child = fork;
if (!$child) {
    close $reader;
    print $writer "from the child\n";
    exit 3;
}
close $writer;
print scalar <$reader>;
waitpid $child, 0;
print $? >> 8, " ", `echo backticks`, system("exit 2;") >> 8, "\n";

my $server = IO::Socket::INET->new(Listen => 5, LocalAddr => "127.0.0.1") or die $@;
if (!fork) {
    my $client = IO::Socket::INET->new(PeerAddr => "127.0.0.1", PeerPort => $server->sockport) or die $@;
    print $client "over TCP\n";
    exit;
}
my $connection = $server->accept;
print scalar <$connection>;
wait;

local $SIG{ALRM} = sub { die "alarm\n" };
eval { alarm 1; sleep 100; };
print $@;
