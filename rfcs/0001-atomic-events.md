# RFC 0001: Atomic Event Transactions

- **Status:** Implemented (`v0.4.0`)
- **Author:** Volt Core

## Summary

All Volt execution occurs inside **atomic event transactions**:

1. Every external entry point (DOM events, timers, network callbacks, Worker results) enters through `runTransaction`.
2. Before running, the runtime snapshots user `state` globals and the active heap semispace.
3. DOM updates are buffered until the transaction succeeds and all `invariant` declarations pass.
4. On any runtime panic (`volt_panic`), buffered DOM updates are discarded and the pre-event snapshot is restored byte-for-byte.
5. Between transactions, the two-semispace copying collector compacts live heap roots when heap usage exceeds threshold.
