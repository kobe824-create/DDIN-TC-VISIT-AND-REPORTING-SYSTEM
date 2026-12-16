require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const path = require('path');
const { PrismaClient } = require(path.join(__dirname, '..', '..', 'node_modules', '@prisma', 'client'));
const { isOfficialDistrictSector } = require('../../shared/rwanda-territories');

const prisma = new PrismaClient();
const DEMO_AGENTS = [
  { agentId: 'DEMO-GASABO-001', name: 'Demo Agent Gasabo One', businessName: 'Demo Shop Gasabo 1', venue: 'Gasabo demo venue 1' },
  { agentId: 'DEMO-GASABO-002', name: 'Demo Agent Gasabo Two', businessName: 'Demo Shop Gasabo 2', venue: 'Gasabo demo venue 2' },
  { agentId: 'DEMO-GASABO-003', name: 'Demo Agent Gasabo Three', businessName: 'Demo Shop Gasabo 3', venue: 'Gasabo demo venue 3' },
];

async function findGasaboLocation() {
  const district = await prisma.territory.findFirst({
    where: { type: 'DISTRICT', isActive: true, name: { equals: 'Gasabo', mode: 'insensitive' } },
    orderBy: { id: 'asc' },
    select: { id: true, name: true },
  });
  if (!district) throw new Error('Active Gasabo territory not found. Load the official Rwanda territory data first.');

  const sectors = await prisma.territory.findMany({
    where: { type: 'SECTOR', isActive: true, parentId: district.id },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  const sector = sectors.find((item) => isOfficialDistrictSector(district.name, item.name));
  if (!sector) throw new Error('No active official sector was found under Gasabo. Load the official Rwanda territory data first.');

  const cell = await prisma.territory.findFirst({
    where: { type: 'CELL', isActive: true, parentId: sector.id },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  if (!cell) throw new Error(`No active cell was found under Gasabo sector ${sector.name}.`);

  const village = await prisma.territory.findFirst({
    where: { type: 'VILLAGE', isActive: true, parentId: cell.id },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  if (!village) throw new Error(`No active village was found under Gasabo cell ${cell.name}.`);
  return { district, sector, cell, village };
}

async function main() {
  if (process.env.DEMO_SEED_ENABLED !== 'true') {
    throw new Error('Set DEMO_SEED_ENABLED=true to explicitly enable demo-agent creation.');
  }
  if (process.env.NODE_ENV === 'production' && process.env.DEMO_SEED_ALLOW_PRODUCTION !== 'true') {
    throw new Error('For production-mode containers, also set DEMO_SEED_ALLOW_PRODUCTION=true to confirm this one-time demo seed.');
  }

  const admin = await prisma.user.findFirst({
    where: { role: 'ADMIN', isActive: true },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (!admin) throw new Error('Create an active Admin account before seeding demo agents.');

  const { district, sector, cell, village } = await findGasaboLocation();
  const assignedTcCount = await prisma.tcTerritoryAssignment.count({
    where: { territoryId: district.id, isActive: true, tc: { is: { role: 'TC', isActive: true } } },
  });
  if (!assignedTcCount) throw new Error('No active TC is assigned to Gasabo. Assign a TC there before using the demo agents.');

  const results = [];
  for (const definition of DEMO_AGENTS) {
    const existing = await prisma.agent.findUnique({ where: { agentId: definition.agentId } });
    if (existing) {
      if (!existing.isDemo || existing.territoryId !== district.id) {
        throw new Error(`Agent code ${definition.agentId} already belongs to a non-demo or non-Gasabo record.`);
      }
      results.push({ agentId: existing.agentId, name: existing.name, created: false });
      continue;
    }

    const agent = await prisma.agent.create({
      data: {
        ...definition,
        address: `Gasabo, ${sector.name}, ${cell.name}, ${village.name}`,
        territoryId: district.id,
        sectorId: sector.id,
        cellId: cell.id,
        villageId: village.id,
        status: 'ACTIVE',
        isDemo: true,
        locationVerified: false,
        createdById: admin.id,
      },
    });
    results.push({ agentId: agent.agentId, name: agent.name, created: true });
  }

  console.log(JSON.stringify({
    territory: [district.name, sector.name, cell.name, village.name].join(' · '),
    activeGasaboTcs: assignedTcCount,
    gps: 'Not prefilled; demo visits can check in without GPS.',
    agents: results,
  }, null, 2));
}

main()
  .catch((error) => {
    console.error('Gasabo demo-agent setup failed:', error.message || error.code || error.name);
    process.exitCode = 1;
  })
  .finally(async () => { await prisma.$disconnect(); });
