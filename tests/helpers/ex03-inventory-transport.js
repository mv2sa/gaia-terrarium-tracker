'use strict';

function getInventoryOriginal(request, url) {
  return request.get(url, { headers: { Connection: 'close' } });
}

async function settleInventoryRequests(promises) {
  const settled = await Promise.allSettled(promises);
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return settled.map(result => result.value);
}

module.exports = { getInventoryOriginal, settleInventoryRequests };
