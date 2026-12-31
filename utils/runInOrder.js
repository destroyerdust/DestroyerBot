const lastTasks = new Map()

/**
 * Run tasks with the same key one after another. A failed task does not stop the next one.
 * Don't start a task from inside another one with the same key, because both would wait forever
 * @param {string} key
 * @param {() => Promise} task
 * @returns {Promise} The result of the task
 */
function runInOrder(key, task) {
  const result = (lastTasks.get(key) ?? Promise.resolve()).then(task)
  const finished = result
    .catch(() => {})
    .then(() => {
      if (lastTasks.get(key) === finished) lastTasks.delete(key)
    })
  lastTasks.set(key, finished)
  return result
}

module.exports = { runInOrder }
