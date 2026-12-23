// Public interface of the duels module (AD-2). Other modules import only from here.
export { createDuels, deleteDuelsUserData, type DuelDeps, type Duels } from './service';
export { duelRoutes } from './routes';
