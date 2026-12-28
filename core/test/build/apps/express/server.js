import express from 'express';

const app = express();
app.get('/', (_request, response) => response.json({ squares: [0, 1, 2, 3, 4].map((n) => n * n) }));
app.listen(3000, () => console.log('Listening on port 3000'));
