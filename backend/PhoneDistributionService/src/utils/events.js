const clients = new Map();

function addClient(userId, response) {
  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(response);
  return () => {
    const userClients = clients.get(userId);
    userClients?.delete(response);
    if (userClients?.size === 0) clients.delete(userId);
  };
}

function publish(userId, event, data) {
  for (const response of clients.get(userId) || []) {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

module.exports = { addClient, publish };
