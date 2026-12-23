import { formatDoctorSummary, runDoctor } from './doctor.js';

const report = await runDoctor({ phase: 'pre-launch' });
process.stdout.write(`${formatDoctorSummary(report)}\n`);
if (report.status !== 'READY') {
  process.exit(1);
}
