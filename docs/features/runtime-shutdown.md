# Runtime shutdown ownership

## Implementation status

The candidate `server.js` constructs one shared lifecycle before service composition and binds
SIGTERM/SIGINT before asynchronous recovery. Production wiring is enabled in this source candidate,
not deployed. The old deployed process remains non-graceful. Exact-image/PID 1 evidence and full
candidate gates are still required before release.

## Coordinator contract

- `createRuntimeLifecycle()` owns one monotonic absolute deadline: 25 seconds by default,
  with the last 5 seconds reserved for disposable-work cancellation and cleanup. Deployment
  allows 35 seconds through Compose; the image declares SIGTERM and retains exec-form Node,
  non-root runtime identity, existing mounts and network MTU 1280.
- `shutdown(signal)` synchronously fences admission. Repeated calls return the same outcome
  promise and do not restart timers. The injected admission middleware is mounted before machine
  routes, CORS, auth-v2 pre-parsing, and body parsers. Rejected requests receive 503 and no CORS.
- `run(label, operation)` owns the operation's actual returned promise, including rejection.
  Response finish/close and disconnected clients never release this ownership. The operation
  must return its complete settlement, including cleanup, not merely a child-process launch.
- `defer(label, dispatch, operation)` reserves ownership **before** calling the dispatcher.
  Duplicate dispatch callbacks are ignored. Dispatch callbacks received after the deadline do
  not start work. An accepted operation can register
  descendants while stopping, but only while its own ownership remains live. Detached work
  must be registered before the parent settles. Dispatch failure before launch rejects and releases
  ownership; a dispatcher throwing after launch records a failure but retains the launched work.
- Producer stop hooks run immediately when shutdown begins. Async stops are retained. A producer
  registered during startup drain is stopped immediately. Scheduler callbacks check admission
  independently of their timer handles, and their complete async bodies are retained.
- Cancellation hooks run at the reserve boundary and must use domain-safe cancellation. They
  must return cancellation **settlement**, including children and temporary-file cleanup. Durable
  writes must not be aborted; restore journals and owner-token locks remain recovery authority.
- Resources close only after accepted operations and stop/cancellation hooks settle. Closes are
  sequential in registration order among dependency-ready resources, never parallel.
  `registerResource(label, close, { after: ['consumer-label'] })` puts a provider after its consumers.
  A failed consumer prevents closing its dependent provider; that skipped close is also a failure.
  Independent closes continue after throws or failure status (including 503). Missing dependencies
  and cycles fail closed after independent cleanup. Deadline expiry prevents starting further closes.
  Hook labels must be unique within each category. Producer/cancellation hooks registered during
  stopping run immediately when their phase has begun, exactly once.
  Register only already-created resources: shutdown must never call a lazy getter to open them.
- Outcomes are `drained`, `failed`, or `timed_out`. A drained outcome proves only explicitly
  registered ownership, not process-wide quiescence. Failed hooks preclude drained success.
  Timeout does not close resources underneath still-running consumers. The process binding forces
  nonzero exit at timeout, or immediately after bounded cleanup returns `failed`. This prevents
  rejected closes and deliberately skipped providers retaining referenced handles forever after
  the coordinator clears its timers. Only `drained` exits naturally; repeat signals never extend
  the original budget. The coordinator itself never exits.

## Explicit handler registration API

`createRuntimeHandlers({ runtimeLifecycle })` from `lib/runtime-handlers.js` returns:

- `handler(label, fn)` for synchronous handlers or handlers returning their **complete** async promise.
- `middleware(label, fn)` for callback middleware: retain ownership until `next(...)`, or until
  its returned promise settles. If it both calls next and returns a promise, retain the promise
  beyond next. This also holds for rejected promises and synchronous exceptions.
- `errorHandler(label, fn)` and `errorMiddleware(label, fn)` with the same ownership choices,
  preserving Express's four-argument error middleware signature.

The app/runtime factories accept `runtimeLifecycle` (the original `lifecycle` alias is retained).
Every production mount receives `runtime.handlers` for explicit registrations:

```js
app.post('/api/example', runtime.handlers.handler('example:write', async (req, res) => {
  await service.write(req.body);
  res.status(204).end();
}));
app.use(runtime.handlers.middleware('example:parser', callbackParser));
app.use(runtime.handlers.errorHandler('example:error', (error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(500).end();
}));
```

Do not wrap an opaque router as one handler; wrap its actual registrations. No Express method,
router stack, response method, or private framework internals are patched. Wrappers preserve
`this`, argument order, `next('route')`/`next('router')`, and normal/error handler arity. Next is
forwarded at most once. Throws/rejections before next route to next(error); a failure after next
cannot safely re-enter the Express stack and instead records `label:after-next` through
`reportFailure(label)`, preventing a drained outcome. A throwing downstream next similarly records
`label:next-threw`. `reportFailure` records a diagnostic label, never sensitive error contents.

Callback next is bound to the live AsyncLocalStorage owner even if called from a foreign async
context. Downstream wrappers and deferred descendants can therefore continue accepted work after
admission closes. A returned promise remains owned even after response finish/close or a disconnect.

**Opaque callback limitation:** a callback middleware that sends a response without next and
returns no settlement promise stays pending, visibly named in the timeout outcome. Finish/close
cannot prove settlement. Such middleware needs an explicit domain completion promise or a verified
synchronous `handler` contract. Never choose handler mode merely to make a callback workflow drain.
Detached mail/jobs/streams must return complete settlement or explicitly use `run`/`defer` before
their parent's ownership ends; no generic wrapper can infer these hidden operations.

Composition supplies `createRouter` and `runtimeCallback(fn)` for callback-only middleware.
`lib/server-wiring/runtime-route-deps.js` is the single constructor/capability bag; routes do
not import any `runtime-*` implementation:

```js
const router = (deps.createRouter || express.Router)();
const runtimeCallback = deps.runtimeCallback || (handler => handler);
router.post('/photo', runtimeCallback(parsePhoto), async (req, res) => {
  try { await storePhoto(req); res.json({ ok: true }); }
  finally { await req.cleanupTempUpload?.(); }
});
router.use(runtimeCallback(function parserError(error, req, res, next) {
  completeCleanup(() => next(error));
}));
```

The marker is an immutable registration descriptor, **not** standalone Express middleware.
Unmarked functions explicitly retain the synchronous/complete-promise contract. The facade
passes the original function to the selected wrapper: no auto-async conversion, no callback
completion or cleanup inference from arity. Arity only preserves Express error dispatch.
An opaque marked callback that never calls next and returns no promise times out even if it
sends a response. A complete-promise parser can stay unmarked, including one that responds
directly on errors. Domain handlers, not the generic adapter, own terminal cleanup.

Callback inventory: app JSON/raw parsers already use explicit `middleware`; the resident-photo
parser now uses the marker. Synchronous gates in auth/invitations/images/sensor assignment and
the overview mount remain handler mode; machine/auth-v2/static operations return completion
promises. Backup and raw-upload parsing retain the domain completion adapters from semantic
remediation; callback-only registrations use the injected marker instead of arity inference.
Do not assume adoption merely from wrapping an opaque router. Runtime adapters are imported only
by composition, not routes; repository import policy is unchanged.

`create-app.js` explicitly wraps its JSON/raw parsers in callback mode and its synchronous gates,
CORS and diagnostics setup in handler mode when a lifecycle is injected. All production route
factories receive `createRouter`, constructing the explicit registration facade with handlers from the request's
injected runtime. Nested registered routers pass through; their actual callbacks are owned. Machine
routes return their entire async body, and auth-v2/pre-parser registrations use the same facade.
Photo multipart parsing supplies a completion promise from the real Multer callback, including its
direct size-error response. Its injected storage engine owns the file pipeline until descriptor
close. An owned input stream ends on client abort so the parser observes truncation and can finish
cleanup; disconnect itself never settles either owner. Terminal photo handlers clean staging after accepted consumers settle.
Static reads use public sendFile completion callbacks rather than opaque serve-static middleware.
Original/archive streaming waits for source close; response close requests destruction only.
The composition bag also injects `sendFile`, `pipeStream`, `createStatic`, and `waitForAllStarted`.
Standalone factories default to Express router/static/file APIs without lifecycle ownership.
Legacy Pi trend fanout requires the injected `waitForAllStarted` capability; standalone callers
using that path must supply the same helper (not Promise.all or a copied fallback). Missing
capability fails before launching readers. V2 trend fanout stays behind its matching service.
`runtime-composition-injection.test.js` inventories every exported route factory, checks actual
server composition with default and overridden capability bags, and rejects runtime imports
in route sources. Passkey sub-factories and the independently mounted static router are included.

## Production ownership inventory and evidence boundaries

`runtime-process.js` registers HTTP as the first producer. The fence and listener close run in
the signal turn; scheduler callbacks independently check admission. Startup recovery is one owned
operation, and its final scheduler/listen steps check the fence. Synchronous composition failures
also trigger cleanup. The old unawaited listener-close overview callback is removed; the domain's
registered resource close is awaited. Failed/timeout outcomes set nonzero status and log only a
fixed status; successful shutdown exits naturally after handles close.

The shared lifecycle reaches backup/restore jobs and cleanup timers; timelapse/quality/FFmpeg,
upload EXIF, thumbnail and timeline workers; Local Auth/Owner queues, mail and invitation delivery;
invitation/sensor databases and each independently labelled lazy passkey adapter. Mailer close
depends on both delivery consumers. Auth ownership preserves synchronous return/throw contracts
for synchronous transactions and getters; ownership promises are not substituted as API values.
Lazy closes inspect owned handles and never initialize a database just to shut it down.
Settled auth/SMTP/passkey request rejections remain observable to their caller/logging but do
not poison future shutdown. Ownership waits for pending work regardless of outcome. Actual
resource-close failures still fail shutdown. Owner close inspects current operations, unpublished
audit entries and continuity outbox; Local Auth checks unresolved recovery/readiness and outbox
state without replaying it. Successful retries clear current obligations; historical errors do not.

`server-shutdown-production.test.js` executes the actual server entry with private synthetic
format-2 roots, normal recovery and scheduling, and private IPC factory barriers. It checks boot,
Local Auth on/off, disconnected caretaker append settlement, accepted export before dispatch,
incomplete JSON parsing, repeated signals and no late listen after startup fencing/failure.
The phase-2 production regressions also exercise a resident-photo callback returning undefined
through a foreign IPC completion after disconnect/fencing, and a rejected consumer close with
a referenced interval and a provider dependency that must stay unclosed. The latter exits 1
within the existing budget rather than hanging after a `failed` result.
The retained domain/process suites cover additional cancellation and deadline cases. These are
not exact-container/PID 1 or deployment evidence, and do not certify all possible descendant
processes. Full changed-file coverage and exact-image no-orphan verification remain release gates.
Old 2.3.1 cannot drain new code.
