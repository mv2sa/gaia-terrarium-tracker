# Services

Phase 1 service modules belong in `lib/services/<domain>.js`. Keep them free of Express request
and response objects, inject filesystem/network collaborators, and cover every branch because
`lib/**/*.js` is held to the Jest 100% coverage gate.
