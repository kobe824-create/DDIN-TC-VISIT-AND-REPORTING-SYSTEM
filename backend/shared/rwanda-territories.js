const authority = require('./rwanda-district-sector-authority.json');

function normalizeAreaName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLocaleUpperCase('en')
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ');
}

const officialPairs = new Set(authority.districts.flatMap((district) =>
  district.sectors.map((sector) => `${normalizeAreaName(district.name)}\u0000${normalizeAreaName(sector)}`)));

function isOfficialDistrictSector(districtName, sectorName) {
  return officialPairs.has(`${normalizeAreaName(districtName)}\u0000${normalizeAreaName(sectorName)}`);
}

function officialSectorsForDistrict(districtName) {
  const district = authority.districts.find((item) => normalizeAreaName(item.name) === normalizeAreaName(districtName));
  return district ? [...district.sectors] : [];
}

module.exports = { authority, normalizeAreaName, isOfficialDistrictSector, officialSectorsForDistrict };
