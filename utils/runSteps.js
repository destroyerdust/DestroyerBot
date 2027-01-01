/**
 * Run steps one after another. One that fails does not stop the next one
 * @param {[string, (subject: Object) => Promise][]} steps - Each with a text for `onError`
 * @param {Object} subject - What every step gets, such as a server
 * @param {(error: Error, text: string) => void} onError
 */
async function runSteps(steps, subject, onError) {
  for (const [text, run] of steps) {
    try {
      await run(subject)
    } catch (error) {
      onError(error, text)
    }
  }
}

module.exports = { runSteps }
