/**
 * @fileoverview Private tickets between members and staff. Messages stay in Discord, and the ticket
 * in MongoDB only says what state it is in.
 */

const { getStaffFilter } = require('./access')
const { act, lockClosedThread } = require('./actions')
const { handleMessage, sweep, startSweeping } = require('./activity')
const { getTranscriptChannelProblem } = require('./archive')
const {
  UNAVAILABLE,
  NOT_A_TICKET,
  NOT_STAFF,
  MAX_REASON_LENGTH,
  formatDays,
  formatNumber,
  isTicketThread,
} = require('./common')
const { handleComponent } = require('./components')
const { getPanelChannelProblem, syncPanel } = require('./panel')
const {
  handleThreadDelete,
  handleChannelDelete,
  handleLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
} = require('./servers')
require('./requests') // Registers its job

module.exports = {
  UNAVAILABLE,
  NOT_A_TICKET,
  NOT_STAFF,
  MAX_REASON_LENGTH,
  getPanelChannelProblem,
  getTranscriptChannelProblem,
  syncPanel,
  formatDays,
  formatNumber,
  isTicketThread,
  getStaffFilter,
  act,
  lockClosedThread,
  handleComponent,
  handleMessage,
  sweep,
  startSweeping,
  handleThreadDelete,
  handleChannelDelete,
  handleLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
