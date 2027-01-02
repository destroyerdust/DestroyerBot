/**
 * @fileoverview Giveaways. The giveaway in MongoDB is the only state: posts are drawn from it and
 * never read back. Every change of its status is one update that checks the old status, so two
 * changes at the same moment can't both happen. The web panel stores a request on the giveaway, and
 * the update that carries it out also clears it.
 */

const {
  UNAVAILABLE,
  NOT_A_HOST,
  ENDED,
  NO_WINNER,
  listMembers,
  getPostUrl,
  findGiveaway,
  mayHost,
  isPostChannel,
} = require('./common')
const { shuffle } = require('./winners')
const { create, end, reroll } = require('./actions')
const { askToCancel, handleClick } = require('./entries')
const { handleGuildRemoved, catchUp } = require('./jobs')

module.exports = {
  UNAVAILABLE,
  NOT_A_HOST,
  ENDED,
  NO_WINNER,
  listMembers,
  getPostUrl,
  shuffle,
  findGiveaway,
  mayHost,
  isPostChannel,
  create,
  end,
  reroll,
  askToCancel,
  handleClick,
  handleGuildRemoved,
  catchUp,
}
