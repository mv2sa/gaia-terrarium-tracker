'use strict';

// Child workers used by this process-proof fixture must evaluate the reviewed
// source inputs, while still executing the real worker code and process lifecycle.
require('./blue-whale-c20-retained-source-view').installRetainedSourceView();
