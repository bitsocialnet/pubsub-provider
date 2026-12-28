# run from the repo root: the Kubo binary of the @pkcprotocol/kubo package (KUBO_BINARY overrides it)
ipfs="$(node -p "require('@pkcprotocol/kubo').path()")"

# add to ipfs
cid=$(echo '{"signature": {}}' | IPFS_PATH=.ipfs "$ipfs" add --quieter --pin=false)
cid=$(IPFS_PATH=.ipfs "$ipfs" cid base32 $cid)
IPFS_PATH=.ipfs "$ipfs" pin add $cid

curl -v localhost:8000/ipfs/$cid
