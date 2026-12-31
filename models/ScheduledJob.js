const mongoose = require('mongoose')

const scheduledJobSchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    guildId: { type: String, required: true },
    // While a job is running, this is when its claim expires
    runAt: { type: Date, default: null },
    // 'waiting' jobs have no run time yet. Finished jobs are deleted
    status: {
      type: String,
      enum: ['waiting', 'pending', 'running', 'failed'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
  }
)

scheduledJobSchema.index({ status: 1, runAt: 1 }, { name: 'due_jobs' })

module.exports = mongoose.model('ScheduledJob', scheduledJobSchema)
