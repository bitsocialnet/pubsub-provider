const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const {expect} = require('chai')

// Never start Docker: the script, dummy dependency directories, and a stand-in
// docker binary all live in a throwaway directory.
describe('stress publisher diagnostics', function () {
  before(function () {
    if (process.platform === 'win32') this.skip()
  })

  let root, stress
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-run-'))
    stress = path.join(root, 'test/stress')
    for (const dir of ['node_modules/undici', 'node_modules/@pkcprotocol/kubo-rpc-client', 'test/stress']) {
      fs.mkdirSync(path.join(root, dir), {recursive: true})
    }
    fs.copyFileSync(path.join(__dirname, 'stress/run.sh'), path.join(stress, 'run.sh'))
    fs.writeFileSync(path.join(root, 'docker'), `#!/bin/bash
case "$*" in
  *"run --rm loadgen") echo "ran $STRESS_SCENARIO"; [ "$FAIL_SCENARIO" != "$STRESS_SCENARIO" ] ;;
  *"logs --no-color community")
    for d in 9ms 99ms 100ms 101.5ms 1s 1m0s 1m2.5s 1h2m3s; do
      echo "validation done duration=$d"
    done
    echo 'dropping message to peer reason="queue full"'
    exit "$LOG_STATUS" ;;
esac
`, {mode: 0o700})
  })
  afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

  const run = (logStatus, fail = '') => spawnSync('bash', ['run.sh'], {
    cwd: stress, encoding: 'utf8',
    env: {
      PATH: root + ':/usr/bin:/bin', STRESS_TRACE_PUBLISHER: 'true', STRESS_LABEL: 'test',
      LOG_STATUS: String(logStatus), FAIL_SCENARIO: fail
    }
  })

  it('keeps the first sample, all long durations and queue drops', () => {
    const result = run(0)
    expect(result.status).to.equal(0)
    const trace = fs.readFileSync(path.join(stress, 'results/test-users-community.log'), 'utf8')
    expect(trace).not.to.contain('duration=99ms')
    for (const item of ['9ms', '100ms', '101.5ms', '1s', '1m0s', '1m2.5s', '1h2m3s']) {
      expect(trace).to.contain('duration=' + item)
    }
    expect(trace).to.contain('queue full')
  })

  it('reports a trace failure but completes both scenarios and preserves the verdict', () => {
    for (const fail of ['', 'users']) {
      const result = run(2, fail)
      expect(result.stdout).to.contain('ran users').and.to.contain('ran clients')
      expect(result.status).to.equal(fail ? 1 : 0)
      expect(result.stderr).to.contain('publisher trace')
    }
  })
})
