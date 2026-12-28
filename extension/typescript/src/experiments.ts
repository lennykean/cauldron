// In the place of VS Code's experimentationService.ts, which asks a server of Microsoft what to try with this person.

export class ExperimentationService {
  async getTreatmentVariable<T>(_name: string, defaultValue: T): Promise<T> {
    return defaultValue;
  }
}
