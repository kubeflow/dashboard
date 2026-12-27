package controllers

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/go-logr/logr"
	profilev1 "github.com/kubeflow/dashboard/components/profile-controller/api/v1"
	istioSecurityClient "istio.io/client-go/pkg/apis/security/v1beta1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

const (
	testProfile  = "team-a"
	oldOwner     = "old@example.com"
	newOwner     = "new@example.com"
	testIDHeader = "x-user"
)

func newOwnerTestReconciler(t *testing.T, objs ...client.Object) *ProfileReconciler {
	t.Helper()
	scheme := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{
		corev1.AddToScheme, rbacv1.AddToScheme, profilev1.AddToScheme, istioSecurityClient.AddToScheme,
	} {
		if err := add(scheme); err != nil {
			t.Fatal(err)
		}
	}
	labels := filepath.Join(t.TempDir(), "labels.yaml")
	if err := os.WriteFile(labels, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	return &ProfileReconciler{
		Client:                     fake.NewClientBuilder().WithScheme(scheme).WithObjects(objs...).Build(),
		Scheme:                     scheme,
		Log:                        logr.Discard(),
		UserIdHeader:               testIDHeader,
		DefaultNamespaceLabelsPath: labels,
	}
}

func ownerTestProfile(owner string) *profilev1.Profile {
	return &profilev1.Profile{
		ObjectMeta: metav1.ObjectMeta{Name: testProfile, UID: "profile-uid"},
		Spec:       profilev1.ProfileSpec{Owner: rbacv1.Subject{Kind: rbacv1.UserKind, Name: owner}},
	}
}

func reconcileOwnerTest(t *testing.T, r *ProfileReconciler) {
	t.Helper()
	req := ctrl.Request{NamespacedName: types.NamespacedName{Name: testProfile}}
	if _, err := r.Reconcile(context.Background(), req); err != nil {
		t.Fatal(err)
	}
}

func get(t *testing.T, r *ProfileReconciler, name, namespace string, obj client.Object) {
	t.Helper()
	if err := r.Get(context.Background(), types.NamespacedName{Name: name, Namespace: namespace}, obj); err != nil {
		t.Fatal(err)
	}
}

func TestReconcileOwnerChangeRevokesPreviousOwner(t *testing.T) {
	r := newOwnerTestReconciler(t, ownerTestProfile(oldOwner))
	reconcileOwnerTest(t, r)

	profile := &profilev1.Profile{}
	get(t, r, testProfile, "", profile)
	profile.Spec.Owner.Name = newOwner
	if err := r.Update(context.Background(), profile); err != nil {
		t.Fatal(err)
	}
	reconcileOwnerTest(t, r)

	ns := &corev1.Namespace{}
	get(t, r, testProfile, "", ns)
	if got := ns.Annotations["owner"]; got != newOwner {
		t.Errorf("namespace owner = %q, want %q", got, newOwner)
	}
	rb := &rbacv1.RoleBinding{}
	get(t, r, "namespaceAdmin", testProfile, rb)
	if len(rb.Subjects) != 1 || rb.Subjects[0].Name != newOwner {
		t.Errorf("subjects = %v, want only %q", rb.Subjects, newOwner)
	}
	if got := rb.Annotations[USER]; got != newOwner {
		t.Errorf("rolebinding user annotation = %q, want %q", got, newOwner)
	}
	policy := &istioSecurityClient.AuthorizationPolicy{}
	get(t, r, AUTHZPOLICYISTIO, testProfile, policy)
	if got := policy.Annotations[USER]; got != newOwner {
		t.Errorf("policy user annotation = %q, want %q", got, newOwner)
	}
	values := policy.Spec.Rules[0].When[0].Values
	if len(values) != 1 || values[0] != newOwner {
		t.Errorf("policy values = %v, want only %q", values, newOwner)
	}
}

func TestReconcileDoesNotAdoptForeignNamespace(t *testing.T) {
	controller := true
	staleRef := metav1.OwnerReference{
		APIVersion: "kubeflow.org/v1", Kind: "Profile", Name: testProfile,
		UID: "deleted-profile-uid", Controller: &controller,
	}
	currentRefNotController := metav1.OwnerReference{
		APIVersion: "kubeflow.org/v1", Kind: "Profile", Name: testProfile, UID: "profile-uid",
	}
	cases := map[string]metav1.ObjectMeta{
		"no annotations":               {},
		"another owner":                {Annotations: map[string]string{"owner": oldOwner}},
		"reference to an older UID":    {OwnerReferences: []metav1.OwnerReference{staleRef}},
		"reference that isn't control": {OwnerReferences: []metav1.OwnerReference{currentRefNotController}},
	}
	for name, meta := range cases {
		t.Run(name, func(t *testing.T) {
			meta.Name = testProfile
			r := newOwnerTestReconciler(t, ownerTestProfile(newOwner), &corev1.Namespace{ObjectMeta: meta})
			reconcileOwnerTest(t, r)

			ns := &corev1.Namespace{}
			get(t, r, testProfile, "", ns)
			if ns.Annotations["owner"] == newOwner {
				t.Error("foreign namespace was adopted")
			}
			bindings := &rbacv1.RoleBindingList{}
			if err := r.List(context.Background(), bindings); err != nil {
				t.Fatal(err)
			}
			if len(bindings.Items) != 0 {
				t.Errorf("created %d rolebindings in a foreign namespace", len(bindings.Items))
			}
		})
	}
}

func TestReconcileRejectsEmptyOwnerChange(t *testing.T) {
	r := newOwnerTestReconciler(t, ownerTestProfile(oldOwner))
	reconcileOwnerTest(t, r)
	profile := &profilev1.Profile{}
	get(t, r, testProfile, "", profile)
	profile.Spec.Owner.Name = ""
	if err := r.Update(context.Background(), profile); err != nil {
		t.Fatal(err)
	}
	reconcileOwnerTest(t, r)

	ns := &corev1.Namespace{}
	get(t, r, testProfile, "", ns)
	if got := ns.Annotations["owner"]; got != oldOwner {
		t.Errorf("namespace owner = %q, want it unchanged", got)
	}
}

func TestSetAnnotations(t *testing.T) {
	ns := &corev1.Namespace{}
	if !setAnnotations(ns, map[string]string{"a": "1"}) || ns.Annotations["a"] != "1" {
		t.Fatal("annotation not added")
	}
	ns.Annotations["keep"] = "me"
	if setAnnotations(ns, map[string]string{"a": "1"}) || setAnnotations(ns, nil) {
		t.Error("reported a change when nothing changed")
	}
	if !setAnnotations(ns, map[string]string{"a": "2"}) || ns.Annotations["keep"] != "me" {
		t.Error("update lost other annotations")
	}
}
