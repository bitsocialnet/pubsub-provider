const {spawn} = require('child_process')
const config = require('./config')
const debugIpfs = require('debug')(`${config.debugNamespace}:ipfs`)

// daemons started by this process that haven't exited yet
const ipfsProcesses = new Set()
let exitHookRegistered = false

// start the kubo daemon, resolves with the child process once the daemon is ready, rejects when it exits
// healthChecks are async functions that return (or throw) a failure when the daemon must be killed,
// they run from 'Daemon is ready' until the daemon exits
// a daemon that isn't ready after startupTimeoutMs (e.g. hung in --migrate) is killed, so the caller can retry
const startIpfsDaemon = ({
  binaryPath, args, env, healthChecks = {}, onExit: recordExit, onHealthCheckFailure,
  healthCheckIntervalMs = 60_000, startupTimeoutMs = 300_000, shutdownTimeoutMs = 30_000
}) => new Promise((resolve, reject) => {
  // kill the daemons when node exits, registered once instead of once per start attempt
  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.on('exit', () => {
      for (const ipfsProcess of ipfsProcesses) {
        ipfsProcess.kill()
      }
    })
  }

  // no shell: exec's 1 MiB output buffer cap would kill the long running daemon, and the pid is kubo's own
  const ipfsProcess = spawn(binaryPath, args, {env: {...process.env, ...env}})
  ipfsProcesses.add(ipfsProcess)
  console.log(`ipfs daemon process started with pid ${ipfsProcess.pid}`)
  let lastError, healthCheckInterval, startupTimeout, forceKillTimer
  let exited = false
  let ready = false
  let tail = ''
  const onExit = (error) => {
    if (exited) return
    exited = true
    ipfsProcesses.delete(ipfsProcess)
    clearTimeout(forceKillTimer)
    recordExit?.()
    clearTimeout(startupTimeout)
    clearInterval(healthCheckInterval)
    reject(error)
  }
  ipfsProcess.stderr.on('data', (data) => {
    lastError = data.toString()
    console.error(data.toString())
  })
  ipfsProcess.stdout.on('data', (data) => {
    data = data.toString()
    debugIpfs(data)
    if (ready || exited || forceKillTimer) return
    const output = tail + data
    tail = output.slice(-'Daemon is ready'.length)
    if (output.includes('Daemon is ready')) {
      ready = true
      clearTimeout(startupTimeout)
      startHealthChecks()
      resolve(ipfsProcess)
    }
  })
  ipfsProcess.on('error', (e) => {
    console.error(e)
    // spawn failed, 'exit' won't be emitted
    if (ipfsProcess.pid === undefined) {
      onExit(e)
    }
  })
  ipfsProcess.on('exit', () => {
    console.error(`ipfs process with pid ${ipfsProcess.pid} exited`)
    onExit(Error(lastError))
  })
  // The checks belong to just this child. Once shutdown starts, use
  // a bounded grace period, even when Kubo no longer answers SIGTERM.
  const tryKill = () => {
    if (exited || forceKillTimer) return
    clearInterval(healthCheckInterval)
    ipfsProcess.kill('SIGTERM')
    forceKillTimer = setTimeout(() => {
      if (!exited) ipfsProcess.kill('SIGKILL')
    }, shutdownTimeoutMs)
  }

  startupTimeout = setTimeout(() => {
    console.log(`ipfs daemon not ready after ${startupTimeoutMs}ms, killing ipfs...`)
    tryKill()
  }, startupTimeoutMs)

  const startHealthChecks = () => {
    if (healthCheckInterval || exited || !Object.keys(healthChecks).length) return
    const pending = new Set()
    healthCheckInterval = setInterval(() => {
      for (const [name, healthCheck] of Object.entries(healthChecks)) {
        if (pending.has(name)) continue
        pending.add(name)
        Promise.resolve().then(healthCheck).catch(error =>
          `ipfs ${name} health check failed: ${error?.message || error}`
        ).then(failure => {
          pending.delete(name)
          if (!failure || exited) return
          console.log(failure)
          onHealthCheckFailure?.(name, !forceKillTimer)
          tryKill()
        })
      }
    }, healthCheckIntervalMs)
  }
})

module.exports = {startIpfsDaemon}
