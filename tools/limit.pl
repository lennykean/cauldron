# Watches over a program and everything that it has started. limit.ts starts this on macOS.
#
#   perl limit.pl PID
#
# For each line that it reads, it writes how many bytes of memory they use together. When its input ends,
# nobody limits them any more, and it ends them all.
#
# It asks the kernel directly. `ps` would need a new process each time, and on a busy Mac it can hang for ten
# seconds. It also only counts what is in memory at the moment. macOS compresses what a program has not used
# for a while, and then a program with 300 MB seems to have 40.

use strict;
use warnings;

# The numbers and the places of the fields are from Apple's sys/proc_info.h and sys/resource.h.
use constant { PROC_INFO => 336, LIST => 1, ABOUT => 2, USAGE => 9, IN_GROUP => 2, STARTED_BY => 6 };

$| = 1;
my $root = shift;
my %members = ();
my (undef, $rootBegan) = about($root);

while (<STDIN>) {
  look();
  print memory(), "\n";
}
# More than once, because a process can start another one in the meantime.
for (1 .. 50) {
  look();
  last unless %members;
  kill KILL => keys %members;
  select undef, undef, undef, 0.02;
}

# A process belongs to the program if its parent or its group does, and then it stays in %members. So it is
# still known after its parent has ended, or after it has left the group.
sub look {
  # The time tells a process from a later one with the same number.
  my %known = (%members, $root => $rootBegan // '');
  my @next = (keys %known, list(IN_GROUP, $root));
  my %groups = ();
  %members = ();
  while (defined(my $pid = shift @next)) {
    next if exists $members{$pid};
    my ($group, $began) = about($pid) or next;
    next if exists $known{$pid} && $known{$pid} ne $began;
    $members{$pid} = $began;
    push @next, list(STARTED_BY, $pid);
    push @next, list(IN_GROUP, $group) unless $groups{$group}++;
  }
}

# As in the Activity Monitor: what is compressed counts, and what programs share, such as their code, does not.
sub memory {
  my $bytes = 0;
  for my $pid (keys %members) {
    my $usage = ask(USAGE, $pid, 0, 96) // next;
    $bytes += unpack 'x72 Q', $usage;
  }
  return $bytes;
}

# The group of a process, and when it has begun. Nothing if it has ended.
sub about {
  my $about = ask(ABOUT, $_[0], 3, 136) // return;
  my ($group, @began) = unpack 'x100 L x16 Q2', $about;
  return ($group, "@began");
}

sub list {
  my ($which, $id) = @_;
  return grep { $_ } unpack 'L*', ask(LIST, $which, $id, 40_000) // '';
}

sub ask {
  my ($what, $id, $kind, $size) = @_;
  my $answer = "\0" x $size;
  # Perl passes an address instead of a number if it is text.
  return syscall(PROC_INFO, $what, 0 + $id, 0 + $kind, 0, $answer, $size) < 0 ? undef : $answer;
}
