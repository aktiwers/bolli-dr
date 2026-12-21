#!/bin/sh
# Bolli DR: adds ISRG Root X1 and X2 (Let's Encrypt's roots, which the certificates of DR's new backend come from)
# to the TV's certificate store, for webOS software that lacks them. The store is on the read-only system: a copy
# of it with the two added is mounted over it, at each start of the TV (the Homebrew Channel runs this from its
# init.d) and once when Bolli DR puts it there. Nothing is done when the store has ISRG Root X1 already (newer
# software) or something else is mounted over it.
# Undo: delete /var/lib/webosbrew/init.d/40-bolli-dr-roots and restart the TV.
ROOTS=/var/lib/webosbrew/bolli-dr
CERTS=/etc/ssl/certs
COPY=/tmp/bolli-dr-certs
X1=MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw

if grep -q "$X1" $CERTS/ca-certificates.crt 2>/dev/null; then
    echo "roots: there"
    exit 0
fi
if grep -q " $CERTS " /proc/mounts; then
    echo "roots: the store is mounted over by another, left alone"
    exit 0
fi
# A copy left by an earlier run this boot is made anew: BusyBox's cp does not copy a link over a link (and nothing
# uses the copy: the store is not mounted over here)
rm -rf $COPY
mkdir -p $COPY && cp -a $CERTS/. $COPY/ || exit 1
for pem in $ROOTS/ISRG_Root_X1.pem $ROOTS/ISRG_Root_X2.pem; do
    cp "$pem" $COPY/ || exit 1
    # The hashed name the TLS library looks a root up by (none without openssl: the bundle has it all the same)
    hash=$(openssl x509 -hash -noout -in "$pem" 2>/dev/null) && ln -s "$(basename "$pem")" "$COPY/$hash.0" 2>/dev/null
    echo >> $COPY/ca-certificates.crt
    cat "$pem" >> $COPY/ca-certificates.crt
done
grep -q "$X1" $COPY/ca-certificates.crt && mount --bind $COPY $CERTS && echo "roots: added"
