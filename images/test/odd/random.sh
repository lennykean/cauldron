# Makes 80 random changes below /random. The same number always gives the same changes.
mkdir -p /random && cd /random
awk -v seed="$1" '
function pick(n) { return int(rand() * n) }
function name() { return substr("abcdefghij", pick(10) + 1, 1) }
function path(  p, n) { p = name(); for (n = 1 + pick(3); n > 0; n--) p = p "/" name(); return p }
function parent(p) { return "mkdir -p \"$(dirname " p ")\"" }
BEGIN {
  srand(seed)
  for (i = 0; i < 80; i++) {
    p = path(); q = path(); kind = pick(20)
    if (kind < 7) print parent(p) " && echo " rand() " > " p
    else if (kind == 7) print "mkdir -p " p
    else if (kind < 10) print "rm -rf " p
    else if (kind == 10) print "rm -rf " p " && mkdir -p " p " && echo " rand() " > " p "/" name()
    else if (kind == 11) print "rm -rf " p " && " parent(p) " && echo " rand() " > " p
    else if (kind == 12) print parent(q) " && mv " p " " q
    else if (kind == 13) print parent(q) " && ln " p " " q
    else if (kind == 14) print parent(q) " && ln -s /random/" p " " q
    else if (kind == 15) print "chmod " pick(8) pick(8) pick(8) pick(8) " " p
    else if (kind == 16) print "chown " pick(3000) ":" pick(3000) " " p
    else if (kind == 17) print "touch -d @" pick(1700000000) " " p
    else if (kind == 18) print parent(q) " && cp -a " p " " q
    else print "for f in " name() "/*; do rm -rf $f; break; done"
  }
}' | while read -r line; do sh -c "$line" 2>/dev/null; done
exit 0
