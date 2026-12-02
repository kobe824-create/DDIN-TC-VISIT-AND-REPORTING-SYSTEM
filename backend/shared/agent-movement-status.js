const movementTimestamp = (event) => event.completedAt || event.reviewedAt || event.requestedAt || null;

const emptyVenueValues = new Set(['-', '—', 'n/a', 'na', 'none', 'null', 'undefined', 'unknown', 'not provided', 'not assigned', 'no venue']);

function hasAssignedVenue(agent) {
  return [agent?.fieldLocation?.venue, agent?.venue].some((value) => {
    const venue = String(value || '').trim();
    return Boolean(venue) && !emptyVenueValues.has(venue.toLocaleLowerCase());
  });
}

function movementStatusForAgent(agent, events = []) {
  const chronological = [...events].sort((a, b) => {
    const timestampDelta = new Date(movementTimestamp(b) || 0) - new Date(movementTimestamp(a) || 0);
    if (timestampDelta) return timestampDelta;
    return Number(Boolean(b.successful)) - Number(Boolean(a.successful));
  });
  const latestMovement = chronological.find((event) => event.successful || event.pending) || null;
  const located = hasAssignedVenue(agent);
  return {
    chronological,
    latestMovement,
    hasAssignedVenue: located,
    status: located ? 'MOVED' : latestMovement?.pending ? 'PENDING' : 'NOT_MOVED',
  };
}

module.exports = { movementTimestamp, hasAssignedVenue, movementStatusForAgent };
