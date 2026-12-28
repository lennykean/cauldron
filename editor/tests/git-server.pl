#!/usr/bin/perl
# A small Git server for tests, which wants a login for everything, like a private repository on GitHub:
#   perl git-server.pl PORT FOLDER USER:PASSWORD [REALM]
# It speaks HTTP, and Git's own programs do the rest. Everything that people do with it is in its output.
use strict;
use warnings;
use IO::Socket::INET;
use IPC::Open2;
use MIME::Base64;
use IO::Uncompress::Gunzip qw(gunzip);

my ($port, $root, $login, $realm) = (@ARGV, 'Test');
my $server = IO::Socket::INET->new(LocalPort => $port, Listen => 16, ReuseAddr => 1) or die "Port $port: $!\n";
$SIG{CHLD} = 'IGNORE';
$| = 1;
print "Listening on $port\n";

while (1) {
	my $client = $server->accept or next;
	if (fork) { close $client; next }
	$SIG{CHLD} = 'DEFAULT';
	1 while answer($client);
	exit;
}

# One request. Returns whether another one can follow.
sub answer {
	my ($client) = @_;
	my $request = <$client> // return 0;
	my ($method, $address) = split ' ', $request;
	my %headers;
	while (defined(my $line = <$client>)) {
		$line =~ s/\r?\n$//;
		last if $line eq '';
		$headers{lc $1} = $2 if $line =~ /^([^:]+):\s*(.*)/;
	}
	print $client "HTTP/1.1 100 Continue\r\n\r\n" if lc($headers{expect} // '') eq '100-continue';
	my $body = body($client, \%headers);
	my ($given) = map { decode_base64($_) } ($headers{authorization} // '') =~ /^Basic (.+)/;
	print "$method $address ", (defined $given ? $given =~ s/:.*//r : 'nobody'), "\n";
	return reply($client, '401 Unauthorized', 'text/plain', "Log in first\n", "WWW-Authenticate: Basic realm=\"$realm\"\r\n") if ($given // '') ne $login;

	my ($path, $service) = $address =~ m{^(/[\w./-]+?)/info/refs\?service=git-(upload|receive)-pack$};
	if ($path && -d "$root$path") {
		my $refs = run('', "$service-pack", '--stateless-rpc', '--advertise-refs', "$root$path");
		my $title = "# service=git-$service-pack\n";
		return reply($client, '200 OK', "application/x-git-$service-pack-advertisement", sprintf('%04x', 4 + length $title) . $title . '0000' . $refs);
	}
	($path, $service) = $address =~ m{^(/[\w./-]+?)/git-(upload|receive)-pack$};
	return reply($client, '200 OK', "application/x-git-$service-pack-result", run($body, "$service-pack", '--stateless-rpc', "$root$path")) if $path && -d "$root$path";
	return reply($client, '404 Not Found', 'text/plain', "There is no such repository\n");
}

sub body {
	my ($client, $headers) = @_;
	my $body = '';
	if (lc($headers->{'transfer-encoding'} // '') eq 'chunked') {
		while ((my $length = hex(<$client> =~ /^([0-9a-f]+)/i ? $1 : 0)) > 0) {
			read $client, $body, $length, length $body;
			<$client>;
		}
		<$client>;
	} elsif ($headers->{'content-length'}) {
		read $client, $body, $headers->{'content-length'};
	}
	return $body if lc($headers->{'content-encoding'} // '') ne 'gzip';
	gunzip(\$body => \my $plain);
	return $plain;
}

sub run {
	my ($input, @command) = @_;
	my $child = open2(my $out, my $in, 'git', @command);
	# Git reads all of its input before it answers.
	print $in $input;
	close $in;
	local $/;
	my $output = <$out>;
	waitpid $child, 0;
	return $output // '';
}

sub reply {
	my ($client, $status, $type, $text, $more) = @_;
	print $client "HTTP/1.1 $status\r\nContent-Type: $type\r\nContent-Length: ", length $text, "\r\nCache-Control: no-cache\r\n", $more // '', "\r\n", $text;
	$client->flush;
	return 1;
}
