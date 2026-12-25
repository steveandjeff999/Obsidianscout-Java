/** Filling in the scouting forms the way a scout does, shared by several workflows. */

const field = (id, label, type, extra = {}) => ({
  id, label, type, required: false, phase: null, options: [], min: null, max: null, step: null, doubleStep: null, pointsPer: null, ...extra,
});

/** The team's own forms. The admin installs them in the scouting workflow, so the tests don't depend on the season's defaults. */
export const FORMS = {
  game: [
    field('autoScore', 'Auto Score', 'counter', { min: 0, max: 10, step: 1, pointsPer: 3 }),
    field('teleopCycles', 'Teleop Cycles', 'counter', { min: 0, max: 30, step: 1, pointsPer: 1 }),
    field('endgame', 'Endgame Result', 'select', {
      options: [{ label: 'Fail', value: 'Fail', points: 0 }, { label: 'Park', value: 'Park', points: 5 }, { label: 'Climb', value: 'Climb', points: 12 }],
    }),
    field('postNotes', 'Workflow notes', 'textarea'),
  ],
  pit: [
    field('driveTrain', 'Drive Train', 'select', { options: [{ label: 'Swerve', value: 'swerve' }, { label: 'Tank', value: 'tank' }] }),
    field('robotWeight', 'Robot Weight', 'number', { min: 0, max: 200 }),
    field('hasAuto', 'Has Auto', 'checkbox'),
    field('robotPhoto', 'Robot Photo', 'image'),
    field('pitNotes', 'Pit Notes', 'textarea'),
  ],
  qual: [
    field('overallRating', 'Overall Rating', 'rating', { min: 1, max: 5 }),
    field('driveNotes', 'Drive Notes', 'textarea'),
  ],
};

export const points = ({ auto, teleop, endgame }) => auto * 3 + teleop + { Fail: 0, Park: 5, Climb: 12 }[endgame];

/** Different, predictable numbers for every robot and match. */
export function plannedEntry(world, team, matchNumber) {
  const strength = world.teams.length - world.teams.indexOf(team);
  return { auto: strength, teleop: strength * 2 + matchNumber, endgame: strength > world.teams.length / 2 ? 'Climb' : 'Park' };
}

export async function pickMatchAndTeam(actor, match, team) {
  await actor.select('#match-select', match.matchKey);
  await actor.settle();
  await actor.select('#team-select', String(team));
  await actor.settle();
}

async function press(actor, id, times) {
  const plus = actor.$(`.counter:has([name="${id}"]) button`).filter({ hasText: /^\+$/ });
  for (let i = 0; i < times; i += 1) await plus.click();
}

/** Answers every question of the match form, going through its phase tabs. Counters are pressed, not typed. */
export async function fillMatchForm(actor, { auto, teleop, endgame, notes = '' }) {
  const phase = (name) => actor.click(`#scouting-tabs [data-tab=${name}]`);
  await phase('auto');
  await press(actor, 'autoScore', auto);
  await phase('teleop');
  await press(actor, 'teleopCycles', teleop);
  await phase('endgame');
  await actor.select('#scouting-form [name=endgame]', endgame);
  await phase('postmatch');
  await actor.fill('#scouting-form [name=postNotes]', notes);
}

/** Forms show what is about to be saved first; this agrees to it. */
export async function confirmReview(actor) {
  await actor.click('.submit-review-backdrop [data-review="confirm"]');
}

export async function submitMatch(actor, match, team, entry) {
  await actor.open('/scout');
  await pickMatchAndTeam(actor, match, team);
  await fillMatchForm(actor, entry);
  const total = Number(await actor.$('#points-total').innerText());
  const response = await actor.during('POST', '/api/scouting', async () => {
    await actor.click('#scout-submit');
    await confirmReview(actor);
  });
  const saved = await response.json();
  await actor.$('.save-receipt').waitFor();
  await actor.settle();
  return { saved, total };
}
