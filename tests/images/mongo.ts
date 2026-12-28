import { commands, sh } from '../src/commands.ts';

export default [
  commands('mongo', {
    version: "mongod --version | grep -o 'db version v[0-9]*'",
    documents: {
      run: sh`
        . ./mongo.sh; start
        ask 'db.t.insertMany([...Array(1000).keys()].map((n) => ({ n, text: "x".repeat(n) }))).acknowledged'
        ask 'print(db.t.countDocuments({ n: { $gte: 500 } }), db.t.findOne({ n: 999 }).text.length)'
        ask 'print(db.t.aggregate([{ $group: { _id: { $mod: ["$n", 3] }, sum: { $sum: "$n" } } }, { $sort: { _id: 1 } }]).toArray())'
        stop
      `,
      limit: 300,
    },
    restart: {
      run: sh`
        . ./mongo.sh; start; ask 'db.t.createIndex({ n: 1 }); db.t.insertMany([{ n: 1 }, { n: 2 }]).acknowledged'; stop
        start; ask 'print(db.t.find({}, { _id: 0 }).sort({ n: -1 }).toArray(), db.t.getIndexes().length)'; stop
      `,
      limit: 300,
    },
  }, { files: ['mongo.sh'] }),
];
