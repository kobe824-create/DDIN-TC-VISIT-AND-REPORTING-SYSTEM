const express = require('express');
const router = express.Router();
const prisma = require('../utils/prisma');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { logAction } = require('../utils/auditLog');
const { isOfficialDistrictSector } = require('../../../shared/rwanda-territories');

const parentTypeFor = { DISTRICT: 'PROVINCE', SECTOR: 'DISTRICT', CELL: 'SECTOR', VILLAGE: 'CELL' };
async function validateTerritoryParent(type, parentId) {
  const parentType = parentTypeFor[type];
  if (!parentType) return type === 'PROVINCE' && !parentId ? null : 'A province cannot have a parent territory.';
  if (!parentId) return `Select a ${parentType.toLowerCase()} for this territory.`;
  const parent = await prisma.territory.findUnique({ where: { id: parentId }, select: { type: true } });
  return parent?.type === parentType ? null : `The parent territory must be a ${parentType.toLowerCase()}.`;
}

router.get('/', authenticateToken, async (req, res) => {
  const { type, parentId } = req.query;
  const locationOptions = String(req.query.purpose || '').toUpperCase() === 'LOCATION';
  if (req.user.role === 'TC' || locationOptions) {
    const assignments = req.user.role === 'TC' ? await prisma.tcTerritoryAssignment.findMany({ where: { tcId: req.user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } }, select: { territoryId: true } }) : [];
    const districtIds = req.user.role === 'TC'
      ? [...new Set(assignments.map(({ territoryId }) => territoryId))]
      : (await prisma.territory.findMany({ where: { type: 'DISTRICT', isActive: true }, select: { id: true } })).map(({ id }) => id);
    if (!districtIds.length) return res.json([]);
    const [districts, allSectors] = await Promise.all([
      prisma.territory.findMany({ where: { id: { in: districtIds }, type: 'DISTRICT', isActive: true }, select: { id: true, name: true, type: true, code: true, parentId: true, isActive: true } }),
      prisma.territory.findMany({ where: { type: 'SECTOR', isActive: true, parentId: { in: districtIds } }, select: { id: true, name: true, type: true, code: true, parentId: true, isActive: true } }),
    ]);
    const districtNameById = new Map(districts.map(({ id, name }) => [id, name]));
    const sectors = allSectors.filter((sector) => isOfficialDistrictSector(districtNameById.get(sector.parentId), sector.name));
    const provinceIds = [...new Set(districts.map(({ parentId }) => parentId).filter(Boolean))];
    const provinces = provinceIds.length ? await prisma.territory.findMany({ where: { id: { in: provinceIds }, type: 'PROVINCE' }, select: { id: true, name: true } }) : [];
    const provinceNameById = new Map(provinces.map(({ id, name }) => [id, name]));
    const districtsWithProvince = districts.map((district) => ({ ...district, parentName: provinceNameById.get(district.parentId) || '' }));
    const sectorIds = sectors.map(({ id }) => id);
    const cells = sectorIds.length ? await prisma.territory.findMany({ where: { type: 'CELL', isActive: true, parentId: { in: sectorIds } }, select: { id: true, name: true, type: true, code: true, parentId: true, isActive: true } }) : [];
    const cellIds = cells.map(({ id }) => id);
    const villages = cellIds.length ? await prisma.territory.findMany({ where: { type: 'VILLAGE', isActive: true, parentId: { in: cellIds } }, select: { id: true, name: true, type: true, code: true, parentId: true, isActive: true } }) : [];
    const hierarchy = [...districtsWithProvince, ...sectors, ...cells, ...villages];
    return res.json(hierarchy.filter((item) => (!type || item.type === type) && (!parentId || item.parentId === parentId)).sort((a, b) => a.name.localeCompare(b.name)));
  }
  const where = {};
  if (type) where.type = type;
  if (parentId) where.parentId = parentId;
  
  const territories = await prisma.territory.findMany({ where, include: { children: true } });
  res.json(territories);
});

router.post('/', authenticateToken, requireRole('ADMIN', 'MANAGER'), async (req, res) => {
  try {
    const parentError = await validateTerritoryParent(req.body.type, req.body.parentId || null);
    if (parentError) return res.status(400).json({ error: parentError });
    const territory = await prisma.territory.create({ data: req.body });
    await logAction(req.user.id, 'CREATE_TERRITORY', 'Territory', territory.id, req.body, req);
    res.status(201).json(territory);
  } catch (error) {
    res.status(400).json({ error: 'Failed to create territory' });
  }
});

router.get('/:id', authenticateToken, async (req, res) => {
  const territory = await prisma.territory.findUnique({
    where: { id: req.params.id },
    include: { children: true, parent: true }
  });
  if (!territory) return res.status(404).json({ error: 'Not found' });
  res.json(territory);
});

router.put('/:id', authenticateToken, requireRole('ADMIN', 'MANAGER'), async (req, res) => {
  try {
    const parentError = await validateTerritoryParent(req.body.type, req.body.parentId || null);
    if (parentError) return res.status(400).json({ error: parentError });
    const territory = await prisma.territory.update({
      where: { id: req.params.id },
      data: req.body
    });
    await logAction(req.user.id, 'UPDATE_TERRITORY', 'Territory', territory.id, req.body, req);
    res.json(territory);
  } catch (error) {
    res.status(400).json({ error: 'Update failed' });
  }
});

router.post('/assignments', authenticateToken, requireRole('ADMIN', 'MANAGER'), async (req, res) => {
  try {
    const { tcId, territoryId } = req.body;
    const [tc, district] = await Promise.all([
      prisma.user.findUnique({ where: { id: tcId }, select: { role: true, isActive: true } }),
      prisma.territory.findUnique({ where: { id: territoryId }, select: { type: true, isActive: true } }),
    ]);
    if (!tc || tc.role !== 'TC' || !tc.isActive) return res.status(400).json({ error: 'Choose an active TC account.' });
    if (!district || district.type !== 'DISTRICT' || !district.isActive) return res.status(400).json({ error: 'TC assignments must be active districts.' });
    const assignment = await prisma.tcTerritoryAssignment.create({
      data: { tcId, territoryId, assignedById: req.user.id }
    });
    await logAction(req.user.id, 'ASSIGN_TERRITORY', 'TcTerritoryAssignment', assignment.id, req.body, req);
    res.status(201).json(assignment);
  } catch (error) {
    res.status(400).json({ error: 'Assignment failed' });
  }
});

router.get('/assignments/all', authenticateToken, requireRole('ADMIN', 'MANAGER'), async (req, res) => {
  const { tcId } = req.query;
  const where = { isActive: true };
  if (tcId) where.tcId = tcId;
  const assignments = await prisma.tcTerritoryAssignment.findMany({
    where,
    include: { territory: true, tc: { select: { id: true, username: true } } }
  });
  res.json(assignments);
});

module.exports = router;
