const MAX_XP = 1_000_000_000

const getXpToNextLevel = (level) => 5 * level ** 2 + 50 * level + 100

const LEVEL_STARTS = []
for (let xp = 0; xp <= MAX_XP; xp += getXpToNextLevel(LEVEL_STARTS.length - 1)) {
  LEVEL_STARTS.push(xp)
}
const MAX_LEVEL = LEVEL_STARTS.length - 1

/**
 * Split an XP total into a level and the progress to the next one
 * @param {number} xp
 * @returns {{level: number, into: number, needed: number}} `into` of the `needed` XP are earned
 */
function getLevelProgress(xp) {
  const level = LEVEL_STARTS.findLastIndex((start) => start <= xp)
  return { level, into: xp - LEVEL_STARTS[level], needed: getXpToNextLevel(level) }
}

module.exports = { MAX_XP, MAX_LEVEL, LEVEL_STARTS, getLevelProgress }
