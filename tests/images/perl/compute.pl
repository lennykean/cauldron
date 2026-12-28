# Hashes, strings, regular expressions and numbers.
use strict;
use warnings;

my (%count, $sum);
$count{ $_ % 1000 } += $_ for 1 .. 500_000;
$sum += $count{$_} for sort { $a <=> $b } keys %count;
print "$sum\n";
my $text = join " ", map { "word$_" } 1 .. 50_000;
my $matches = () = $text =~ /\bword\d*7\b/g;
(my $changed = $text) =~ s/(\d+)/$1 * 2/ge;
print "$matches ", length $changed, "\n";
sub fib { my $n = shift; $n < 2 ? $n : fib($n - 1) + fib($n - 2) }
print fib(22), "\n";
my @sorted = sort { $a <=> $b } map { ($_ * 7919) % 100_003 } 1 .. 100_000;
print "$sorted[0] $sorted[-1]\n";
