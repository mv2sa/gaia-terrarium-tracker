'use strict';

const fs = require('fs');
const path = require('path');

// A deadline can only reject: it never substitutes elapsed time for an observed
// event. Every completion path disposes the event subscription and deadline.
function withDeadline(subscribe, { timeoutMs = 10000, message = 'Fixture event deadline.' } = {}) {
  let expire, dispose;
  const deadline = new Promise((_resolve, reject) => { expire = () => reject(new Error(message)); });
  const timer = setTimeout(expire, timeoutMs);
  const event = new Promise((resolve, reject) => { dispose = subscribe(resolve, reject); });
  return Promise.race([event, deadline]).finally(() => { clearTimeout(timer); dispose?.(); });
}

function waitForChildMessage(child, { accept = () => true, closedValue, ...deadline } = {}) {
  return withDeadline((resolve, reject) => {
    const message = value => { try { if (accept(value)) resolve(value); } catch (error) { reject(error); } };
    const close = () => closedValue === undefined ? reject(new Error('Fixture closed before message.')) : resolve(closedValue);
    const error = () => reject(new Error('Fixture child failed.'));
    child.on('message', message); child.once('close', close); child.once('error', error);
    return () => { child.removeListener('message', message); child.removeListener('close', close); child.removeListener('error', error); };
  }, deadline);
}

// Subscribe immediately after spawning, before triggering the fixture action.
function waitForChildClose(child, deadline) {
  return withDeadline((resolve, reject) => {
    const close = (code, signal) => resolve({ code, signal });
    const error = () => reject(new Error('Fixture child failed.'));
    child.once('close', close); child.once('error', error);
    return () => { child.removeListener('close', close); child.removeListener('error', error); };
  }, deadline);
}

function waitForReadableEnd(stream, deadline) {
  return withDeadline((resolve, reject) => {
    const end = () => resolve();
    const error = () => reject(new Error('Fixture output failed.'));
    stream.once('end', end); stream.once('error', error);
    if (stream.readableEnded) end();
    stream.resume();
    return () => { stream.removeListener('end', end); stream.removeListener('error', error); };
  }, deadline);
}

function waitForJsonFile(file, deadline) {
  return withDeadline((resolve, reject) => {
    const check = () => {
      try { resolve(JSON.parse(fs.readFileSync(file, 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) reject(error); }
    };
    // Watch before the initial check, closing the creation/subscription race.
    // A partial write waits for the next actual change, never a polling timer.
    const watcher = fs.watch(path.dirname(file), (_event, name) => {
      if (name === null || String(name) === path.basename(file)) check();
    });
    watcher.once('error', reject);
    check();
    return () => { watcher.removeListener('error', reject); watcher.close(); };
  }, deadline);
}

module.exports = { waitForChildMessage, waitForChildClose, waitForReadableEnd, waitForJsonFile };
