// The BSIP-13 registry and Multicall3 on Ethereum mainnet.
const registry = '0x85085e9074542f7608d6b54f1151448f0f54b011'
const multicall3 = '0xca11bde05977b3631167028862be2a173976ca11'
const registryWord = registry.slice(2).padStart(64, '0')

// Multicall3 can call arbitrary contracts. Accept only the canonical ABI layout
// for aggregate3((address target, bool allowFailure, bytes callData)[]) so all
// targets are checked, including those after a variable-length call.
const isRegistryBatch = (data) => {
  if (!data.startsWith('0x82ad56cb')) return false
  const args = data.slice(10)
  const word = index => args.slice(index * 64, (index + 1) * 64)
  const number = index => Number('0x' + word(index))
  const count = number(1)
  if (args.length % 64 || number(0) !== 32 || !count || count > args.length / 64) return false

  // Tuple offsets are relative to the start of the array's offset table.
  let cursor = 2 + count
  for (let i = 0; i < count; i++) {
    if (number(2 + i) !== (cursor - 2) * 32 || word(cursor) !== registryWord) return false
    if (number(cursor + 1) > 1 || number(cursor + 2) !== 96) return false
    const byteLength = number(cursor + 3)
    if (byteLength < 4 || byteLength > args.length / 2) return false
    cursor += 4 + Math.ceil(byteLength / 32)
  }
  return cursor * 64 === args.length
}

const isRpcId = id => id == null || typeof id === 'string' || Number.isFinite(id)

const isAllowedBsoRequest = (request) => {
  const {id, method, params = []} = request ?? {}
  if (!isRpcId(id) || !Array.isArray(params)) return false
  if (method === 'eth_chainId' || method === 'net_version') return params.length === 0

  // Never allow an eth_call with a state override or without a destination.
  if (method !== 'eth_call' || params.length > 2) return false
  const call = params[0]
  if (typeof call?.to !== 'string') return false
  if (params.length === 2 && typeof params[1] !== 'string') return false
  for (const [field, value] of Object.entries(call)) {
    if (!['to', 'data', 'input', 'from', 'gas', 'value'].includes(field) || typeof value !== 'string') return false
  }
  if (call.data !== undefined && call.input !== undefined) return false
  const data = call.data ?? call.input
  if (typeof data !== 'string' || !/^0x[0-9a-f]{8,}$/i.test(data) || data.length % 2) return false

  const to = call.to.toLowerCase()
  return to === registry || (to === multicall3 && isRegistryBatch(data.toLowerCase()))
}

const forbiddenBsoResponse = id => JSON.stringify({
  jsonrpc: '2.0',
  id: isRpcId(id) ? id : null,
  error: {
    code: 429,
    event: -33200,
    message: 'Forbidden Bitsocial Content Only, Method Or Address Not Allowed',
    details: 'This RPC serves Bitsocial content only. Contact RPC admin to have method or address whitelisted.'
  }
})

// Only forward the validated fields. A second JSON parser upstream must not
// reinterpret duplicate keys in the original request.
const encodeBsoRequest = ({id, method, params}) => JSON.stringify({jsonrpc: '2.0', id, method, params})

module.exports = {isAllowedBsoRequest, forbiddenBsoResponse, encodeBsoRequest}
