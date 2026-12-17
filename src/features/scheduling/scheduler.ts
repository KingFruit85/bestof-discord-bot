import { SchedulingService } from './service.js';
import { getDueGuilds, updateNextPostTime, getRecapEnabledGuilds } from './queries.js';

export class Scheduler {
  private schedulingService: SchedulingService;
  private interval: NodeJS.Timeout | null = null;

  constructor(schedulingService: SchedulingService) {
    this.schedulingService = schedulingService;
  }

  start() {
    // Run every five minutes
    this.interval = setInterval(() => {
      this.checkTasks().catch((error) => console.error('Scheduler tick failed:', error));
    }, 300 * 1000);
    console.log('Scheduler started.');
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      console.log('Scheduler stopped.');
    }
  }

  private async checkTasks() {
    const now = new Date();
    const currentHour = now.getHours();

    // Only run tasks between 8 AM and 10 AM (08:00 - 09:59)
    if (currentHour < 8 || currentHour >= 10) {
      console.log('Scheduler is active only between 08:00 and 10:00. Skipping tasks.');
      return;
    }

    await this.handleRandomPosts();
    await this.handleMonthlyRecaps();
  }

  private async handleRandomPosts() {
    console.log('Scheduler checking for due posts...');
    const dueGuilds = await getDueGuilds();

    if (dueGuilds.length > 0) {
      console.log(`Found ${dueGuilds.length} guild(s) with due posts.`);
    }

    for (const guild of dueGuilds) {
      try {
        await this.schedulingService.postRandomNomination(guild.guild_id);

        const now = new Date();
        let nextPostTime = new Date();
        switch (guild.random_post_schedule) {
          case 'daily':
            nextPostTime.setDate(now.getDate() + 1);
            break;
          case 'every_other_day':
            nextPostTime.setDate(now.getDate() + 2);
            break;
          case 'weekly':
            nextPostTime.setDate(now.getDate() + 7);
            break;
        }
        nextPostTime.setHours(9, 0, 0, 0);

        await updateNextPostTime(guild.guild_id, nextPostTime);
        console.log(`Posted for guild ${guild.guild_id} and scheduled next post for ${nextPostTime.toISOString()}`);
      } catch (error) {
        console.error(`Error processing scheduled post for guild ${guild.guild_id}:`, error);
      }
    }
  }

  private async handleMonthlyRecaps() {
    // On the 1st, every tick in the window tries each guild; recap_history
    // (isRecapClaimed/claimRecap) makes every call after a successful post a
    // no-op, including after a restart. The 1st is judged in the process's
    // timezone (getDate()), while the recapped month comes from Postgres
    // current_date, so the two must share a timezone (both are UTC today;
    // neither sets TZ).
    if (new Date().getDate() !== 1) {
      return;
    }

    console.log('Scheduler checking for monthly recaps...');
    const recapGuilds = await getRecapEnabledGuilds();
    for (const guild of recapGuilds) {
      try {
        await this.schedulingService.postMonthlyRecap(guild.guild_id);
      } catch (error) {
        console.error(`Error processing monthly recap for guild ${guild.guild_id}:`, error);
      }
    }
  }
}
