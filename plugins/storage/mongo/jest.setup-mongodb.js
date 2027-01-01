const { MongoBinary } = require('mongodb-memory-server')

module.exports = async function prepareMongoBinary() {
    // Resolve the shared binary once before parallel suites can race for its download lock.
    await MongoBinary.getPath()
}
