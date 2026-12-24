// Shard 5 of the main lifecycle tests (see fixtures/sharded-test.ts).
import { setTestShard } from './fixtures/sharded-test.js'

setTestShard(4, 8)
await import('./main-lifecycle.suite.js')
