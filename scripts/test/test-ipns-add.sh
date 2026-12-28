# run from the repo root: the Kubo binary of the @pkcprotocol/kubo package (KUBO_BINARY overrides it)
ipfs="$(node -p "require('@pkcprotocol/kubo').path()")"

# add to ipfs
cid=$(echo '{"signature": {}}' | IPFS_PATH=.ipfs "$ipfs" add --quieter --pin=false)
cid=$(IPFS_PATH=.ipfs "$ipfs" cid base32 $cid)
IPFS_PATH=.ipfs "$ipfs" pin add $cid

# gen key
IPFS_PATH=.ipfs "$ipfs" key rm test-ipns-add
IPFS_PATH=.ipfs "$ipfs" key gen test-ipns-add

# publish name
ipns_name=$(IPFS_PATH=.ipfs "$ipfs" name publish /ipfs/$cid --ttl 60s --lifetime 999999h --key=test-ipns-add --quieter)

curl -v localhost:8000/ipns/$ipns_name
