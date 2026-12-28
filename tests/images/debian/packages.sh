# Makes a Debian package, installs it and removes it.
mkdir -p package/DEBIAN package/usr/bin
cat >package/DEBIAN/control <<END
Package: greeting
Version: 1.0-1
Architecture: all
Maintainer: Nobody <nobody@example.com>
Depends: bash
Description: Says hello
END
cat >package/DEBIAN/postinst <<'END'
#!/bin/sh
echo "configured with: $*"
END
printf '#!/bin/bash\necho hello from the package\n' >package/usr/bin/greet
chmod 755 package/DEBIAN/postinst package/usr/bin/greet
dpkg-deb --root-owner-group --build package greeting.deb
dpkg-deb --info greeting.deb | grep -E 'Package|Version'
dpkg-deb --contents greeting.deb | awk '{ print $1, $2, $6 }'
