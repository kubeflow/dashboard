import * as k8s from '@kubernetes/client-node';

/** Retrieve Dashboard configmap Name */
const {
  DASHBOARD_CONFIGMAP = "dashboard-config",
  LOGOUT_URL = '/logout'
} = process.env;

/** Information about the Kubernetes hosting platform. */
export interface PlatformInfo {
  provider: string;
  providerName: string;
  kubeflowVersion: string;
  logoutUrl: string;
}

/** Wrap Kubernetes API calls in a simpler interface for use in routes. */
export class KubernetesService {
  private namespace = process.env.POD_NAMESPACE || 'kubeflow';
  private coreAPI: k8s.CoreV1Api;
  private dashboardConfigMap = DASHBOARD_CONFIGMAP;

  constructor(private kubeConfig: k8s.KubeConfig) {
    console.info('Initializing Kubernetes configuration');
    this.kubeConfig.loadFromDefault();
    const context =
        this.kubeConfig.getContextObject(this.kubeConfig.getCurrentContext());
    if (context && context.namespace) {
      this.namespace = context.namespace;
    }
    this.coreAPI = this.kubeConfig.makeApiClient(k8s.CoreV1Api);
  }

  /** Retrieves the list of namespaces from the Cluster. */
  async getNamespaces(): Promise<k8s.V1Namespace[]> {
    try {
      const namespaceList = await this.coreAPI.listNamespace();
      return namespaceList.items;
    } catch (err) {
      console.error('Unable to fetch Namespaces:', err.body || err);
      return [];
    }
  }

  /** Retrieves the configmap data for the central dashboard. */
  async getConfigMap(): Promise<k8s.V1ConfigMap> {
    try {
      const configMap = await this.coreAPI.readNamespacedConfigMap({name: this.dashboardConfigMap, namespace: this.namespace});
      return configMap;
    } catch (err) {
      console.error('Unable to fetch ConfigMap:', err.body || err);
      return null;
    }
  }

  /** Retrieves the list of events for the given Namespace from the Cluster. */
  async getEventsForNamespace(namespace: string): Promise<k8s.CoreV1Event[]> {
    try {
      const eventList = await this.coreAPI.listNamespacedEvent({namespace});
      return eventList.items;
    } catch (err) {
      console.error(
          `Unable to fetch Events for ${namespace}:`, err.body || err);
      return [];
    }
  }

  /** Returns the cluster provider and the version set by the distribution. */
  async getPlatformInfo(): Promise<PlatformInfo> {
    const provider = await this.getProvider();
    return {
      kubeflowVersion: process.env.KUBEFLOW_VERSION?.trim() || 'unknown',
      provider,
      providerName: provider.split(':')[0],
      logoutUrl: LOGOUT_URL,
    };
  }

  /**
   * Retrieves Kubernetes Node information.
   */
  async getNodes(): Promise<k8s.V1Node[]> {
    try {
      const nodeList = await this.coreAPI.listNode();
      return nodeList.items;
    } catch (err) {
      console.error('Unable to fetch Nodes', err.body || err);
      return [];
    }
  }

  /**
   * Returns the provider identifier or 'other://' from the K8s cluster.
   */
  private async getProvider(): Promise<string> {
    let provider = 'other://';
    try {
      const nodes = await this.getNodes();
      const foundProvider = nodes.map((n) => n.spec.providerID).find(Boolean);
      if (foundProvider) {
        provider = foundProvider;
      }
    } catch (err) {
      console.error('Unable to fetch Node information:', err.body || err);
    }
    return provider;
  }
}
